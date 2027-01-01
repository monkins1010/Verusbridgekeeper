'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ethers = require('ethers');
const { utils } = require('web3');
const ethInteractor = require('../../ethInteractor.js');
const { _internal } = ethInteractor;

const coder = ethers.utils.defaultAbiCoder;
const ZERO = '0x' + '00'.repeat(20);
const SEND = 'tuple(address currency,uint64 amount,address destination,uint176 refundAddress,uint32 launchTxIndexPlusOne)';
const LAUNCH = 'tuple(uint256 tokenID,address ERCContract,address iaddress,address parent,uint8 flags,string name)';
const PENDING = `tuple(bytes32 importTxid,uint32 nout,bytes32 confirmedNotarizationTxid,uint32 confirmedNotarizationN,${SEND}[] transfers,${LAUNCH}[] launchTxs,uint64 fees,uint128 cceHeightsAndIndex,uint176[3] exporters,uint64 nonce,uint64 submittedAt,uint8 state)`;
const NOW = 1000000000;

const txidOf = (n) => '0x' + n.toString(16).padStart(2, '0').repeat(32);

function encodePending(txid, name) {
    return coder.encode([PENDING], [{
        importTxid: txid, nout: 1, confirmedNotarizationTxid: txidOf(0x22), confirmedNotarizationN: 2,
        transfers: [{ currency: ZERO, amount: 5, destination: ZERO, refundAddress: 7, launchTxIndexPlusOne: 1 }],
        launchTxs: [{ tokenID: 9, ERCContract: ZERO, iaddress: ZERO, parent: ZERO, flags: 34, name }],
        fees: 3, cceHeightsAndIndex: 4, exporters: [1, 2, 3], nonce: 5, submittedAt: NOW - 1, state: 1,
    }]);
}

// 'zzzz' with its first byte replaced by 0xff, which is never valid UTF-8
const encodeBadName = (txid) => encodePending(txid, 'zzzz').replace('7a7a7a7a', 'ff7a7a7a');

// The storage keys are hashes, so serve the queue for the first key and the records, in order, for the others.
function queueContract(txids, records) {
    const replies = [coder.encode(['bytes32[]'], [txids]), ...records];
    return { methods: { storageGlobal: () => ({ call: async () => replies.shift() || '0x' }) } };
}

test('a launch name that is not valid UTF-8 does not hide the other pending imports', async () => {
    const txids = [1, 2, 3].map(txidOf);
    _internal.setState({
        web3: { utils, eth: { getBlock: async () => ({ timestamp: NOW }) } },
        delegatorContract: queueContract(txids, [encodePending(txids[0], 'good'), encodeBadName(txids[1]), encodePending(txids[2], 'fine')]),
    });
    const pending = await _internal.getPendingImportsForDaemon();
    assert.deepEqual(pending.map(p => '0x' + p.export.txid), [txids[0], txids[2]]);
});

test('bridge status reports an import with an unreadable name as undecodable', async () => {
    _internal.setState({ web3: { utils }, delegatorContract: { methods: { storageGlobal: () => ({ call: async () => encodeBadName(txidOf(1)) }) } } });
    const state = await _internal.buildPendingImportState(txidOf(1), [], NOW);
    assert.equal(state.status, 'undecodable');
    assert.ok(state.error);
});

function voteContract(readReplies) {
    const counts = { reads: 0, simulated: 0 };
    return {
        counts,
        methods: {
            storageGlobal: () => ({ call: () => readReplies[counts.reads++]() }),
            setVerusData: () => ({ call: async () => { counts.simulated++; throw new Error('stop before sending'); } }),
        },
    };
}

test('a vote retried while the first is still reading the import is refused', async () => {
    let finishRead;
    const contract = voteContract([
        () => new Promise(resolve => { finishRead = resolve; }),
        async () => encodePending(txidOf(1), 'good'),
    ]);
    _internal.setState({ web3: { utils }, noaccount: false, account: { address: ZERO }, delegatorContract: contract });
    const params = ['01'.repeat(32), true];

    const first = ethInteractor.approveOrRejectAcceptedImport(params);
    const retry = await ethInteractor.approveOrRejectAcceptedImport(params);
    assert.equal(retry.result.retryable, true);
    assert.equal(contract.counts.reads, 1);

    finishRead(encodePending(txidOf(1), 'good'));
    await first;
    assert.equal(contract.counts.simulated, 1);

    // the failed preflight released the guard
    await ethInteractor.approveOrRejectAcceptedImport(params);
    assert.equal(contract.counts.simulated, 2);
});

test('every early exit of a vote releases the guard', async () => {
    const contract = voteContract([
        async () => '0x',
        async () => { throw new Error('read failed'); },
        async () => encodePending(txidOf(1), 'good'),
    ]);
    _internal.setState({ web3: { utils }, noaccount: false, account: { address: ZERO }, delegatorContract: contract });
    const params = ['01'.repeat(32), true];
    assert.match((await ethInteractor.approveOrRejectAcceptedImport(params)).result.message, /No pending import/);
    assert.equal((await ethInteractor.approveOrRejectAcceptedImport(params)).result.result, 'read failed');
    await ethInteractor.approveOrRejectAcceptedImport(params);
    assert.equal(contract.counts.simulated, 1);
});

// Mirrors ExportManager.getReadyExportsByRange: contiguous sets from startHeight that end below the range end.
function exportContract(sets, maxSets, refusal = 'Returned error: execution reverted') {
    const calls = [];
    return {
        calls,
        methods: {
            getReadyExportsByRange: (start, end) => ({
                call: async () => {
                    calls.push(Number(end));
                    const inRange = sets.filter(s => s.startHeight >= Number(start) && s.endHeight < end);
                    if (inRange.length > maxSets) throw new Error(refusal);
                    return inRange;
                },
            }),
        },
    };
}

const makeSets = (count, from = 1000, span = 2) => Array.from({ length: count }, (_, i) =>
    ({ startHeight: from + i * span, endHeight: from + (i + 1) * span - 1 }));

for (const refusal of ['Returned error: execution reverted', 'Returned error: out of gas', 'Returned error: query timeout exceeded']) {
    test('a dense backlog is read in contiguous pieces when the node refuses it: ' + refusal, async () => {
        const sets = makeSets(45);
        const contract = exportContract(sets, 7, refusal);
        _internal.setState({ delegatorContract: contract });

        const seen = [sets[0]];
        while (seen.length < sets.length) {
            const last = seen[seen.length - 1];
            const got = await _internal.getReadyExportsPrefix(String(last.startHeight), 5000, last.endHeight);
            assert.deepEqual(got[0], last);
            assert.ok(got.length > 1, 'no progress after ' + last.endHeight);
            seen.push(...got.slice(1));
        }
        assert.deepEqual(seen, sets);
    });
}

test('a refused burst behind a long quiet gap is still reached', async () => {
    const sets = [{ startHeight: 1000, endHeight: 1001 }, { startHeight: 1002, endHeight: 9000 }, ...makeSets(30, 9001)];
    _internal.setState({ delegatorContract: exportContract(sets, 5) });
    const got = await _internal.getReadyExportsPrefix(1000, 20000, 1001);
    assert.deepEqual(got, sets.slice(0, got.length));
    assert.ok(got.length > 1);
});

test('the bisection stops with a clear error when the next set cannot be read at all', async () => {
    const contract = exportContract(makeSets(5), 1);
    _internal.setState({ delegatorContract: contract });
    await assert.rejects(_internal.getReadyExportsPrefix(1000, 5000, 1001), /refuses blocks 1000 to/);
    assert.ok(contract.calls.length < 20);
});

test('other provider errors are not retried, and a sparse range is unchanged', async () => {
    const broken = exportContract(makeSets(5), 1, 'connection not open');
    _internal.setState({ delegatorContract: broken });
    await assert.rejects(_internal.getReadyExportsPrefix(1000, 5000, 1001), /connection not open/);
    assert.equal(broken.calls.length, 1);

    const sets = makeSets(30);
    const fine = exportContract(sets, 100);
    _internal.setState({ delegatorContract: fine });
    assert.deepEqual(await _internal.getReadyExportsPrefix(1000, 5000, 1001), sets.slice(0, 20));
    assert.deepEqual(fine.calls, [1100]);
});
