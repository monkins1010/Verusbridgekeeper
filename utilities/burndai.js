const log = console.log;
console.log = () => {};
const verusDelegatorAbi = require('../abi/VerusDelegator.json');
const daiPotAbi = require('../abi/DaiPot.json');
const confFile = require('../confFile.js')
const Web3 = require('web3');
const VDXF_SYSTEM_DAI_HOLDINGS = "0x000000000000000000000000334711b41Cf095C9D44d1a209f34bf3559eA7640";
const VDXFID_DAI_DSR_SUPPLY = "0x00000000000000000000000084206E821f7bB4c6F390299c1367600F608c28C8";
const VDXFID_TIMESTAMP = "0x0000000000000000000000007d6505549c434ef651d799ede5f0d3f698464fcf";
const DSR_POT_CONTRACT = "0x197e90f9fad81970ba7976f33cbd77088e5d7cf7"
const ticker = process.argv.indexOf('-testnet') > -1 ? "VRSCTEST" : "VRSC";
// DAI i-address (hex) whose custody ledger burnFees measures the DSR against.
const DAI_IADDRESS = ticker === "VRSC" ? "0x8b72F1c2D326d376aDd46698E385Cf624f0CA1dA" : "0xcce5d18f305474f1e0e0ec1c507d8c85e7315fdf";
const SATS_TO_WEI = "10000000000";
const settings = confFile.loadConfFile(ticker);
const { exit } = require('process');
const web3 = new Web3(new Web3.providers.WebsocketProvider(settings.ethnode));
const account = web3.eth.accounts.privateKeyToAccount(settings.privatekey);
const delegatorContract = new web3.eth.Contract(verusDelegatorAbi, settings.delegatorcontractaddress);
const daiPotContractInstance = new web3.eth.Contract(daiPotAbi, DSR_POT_CONTRACT);
const CoinGeckoETH = 'https://api.coingecko.com/api/v3/coins/ethereum'

const main = async () => {

    // burnFees burns the DAI the DSR holds above the DAI custody ledger (what Verus can claim), not above
    // VDXF_SYSTEM_DAI_HOLDINGS. The two should match; a difference means the DAI accounting has drifted.
    const daiMapping = await delegatorContract.methods.verusToERC20mapping(DAI_IADDRESS).call();
    const verusDAIOwed = new web3.utils.toBN(daiMapping.tokenIndex).mul(new web3.utils.toBN(SATS_TO_WEI));
    const recordedHoldings = await delegatorContract.methods.claimableFees(VDXF_SYSTEM_DAI_HOLDINGS).call();
    if (!verusDAIOwed.eq(new web3.utils.toBN(recordedHoldings))) {
        log("Note: DAI ledger", web3.utils.fromWei(verusDAIOwed, "ether"), "DAI differs from recorded DAI holdings",
            web3.utils.fromWei(recordedHoldings, "ether"), "DAI");
    }
    const verusDAIHoldings = verusDAIOwed;
    const verusDAIDSRSupply = await delegatorContract.methods.claimableFees(VDXFID_DAI_DSR_SUPPLY).call();
    const chi = await daiPotContractInstance.methods.chi().call();

    const ten = new web3.utils.BN(10);
    const RAY = ten.pow(new web3.utils.BN(27));

    const dsrmulbychi = new web3.utils.toBN(verusDAIDSRSupply).mul(new web3.utils.toBN(chi));

    const DAIPlusIntrest = dsrmulbychi.div(RAY);

    const totalfees = DAIPlusIntrest.sub(new web3.utils.toBN(verusDAIHoldings));

    const fees = web3.utils.fromWei(totalfees, "ether");

    log("Amount to Burn: ", fees, " DAI");
    let gasfee;
    try {
      gasfee = await delegatorContract.methods.burnFees("0x00").estimateGas({ from: account.address });
    } catch (error) {
      console.error("estimating gas error, probably to soon after last burn, try again later.")
      exit(0);

     }

    const gasPrice = await web3.eth.getGasPrice();
    
    const gasCost = web3.utils.toBN(gasfee).mul(web3.utils.toBN(gasPrice));
    log("The burn will cost: ", web3.utils.fromWei(gasCost), "ETH in GAS FEES, GAS is: ", web3.utils.fromWei(gasPrice, "gwei"), " gwei");
    let ethUsdPrice;
    const quoteController = new AbortController();
    const quoteTimeout = setTimeout(() => quoteController.abort(), 5000);
    try {
        const response = await fetch(CoinGeckoETH, { signal: quoteController.signal });
        if (!response.ok) {
            throw new Error(`CoinGecko returned HTTP ${response.status}`);
        }
        const quote = await response.json();
        const price = Number(quote?.market_data?.current_price?.usd);
        if (!Number.isFinite(price)) {
            throw new Error('CoinGecko returned an invalid ETH price');
        }
        ethUsdPrice = price;
    } catch (error) {
        // eslint-disable-next-line no-console
        console.error('%s: fetching prices %s', Date().toString(), error)
    } finally {
        clearTimeout(quoteTimeout);
    }
    if (ethUsdPrice !== undefined) {
        log("The burn will refund you approx: ", (ethUsdPrice * web3.utils.fromWei(gasCost)), " DAI");
    }

    if(parseFloat(fees) < 1000 ) {
        log("You need to have at least 1000 DAI in fees to burn");
        exit(0);
    }
    const lastBurnTimestamp = await delegatorContract.methods.claimableFees(VDXFID_TIMESTAMP).call();
    const twentyFourHoursAgo = new Date().getTime() - (24 * 60 * 60 * 1000);
    const lastBurnTimestampDate = new Date(parseInt(lastBurnTimestamp) * 1000).getTime();

    if (lastBurnTimestampDate > twentyFourHoursAgo) { 
        log("You can only burn once per day, last burn was: ", new Date(parseInt(lastBurnTimestamp) * 1000).toUTCString());
        exit(0);
    }

    if (process.argv.indexOf('-burn') > -1) {
        web3.eth.accounts.wallet.add(account);
        log("Please wait this can take a while...");
        await delegatorContract.methods.burnFees("0x00").send({ from: account.address, gas: (gasfee * 2) });
    } else {
        log("If you want to burnFees the DAI back to the Bridge.vETH, run the script with -burn");
    }
    exit(0);
}
main();

