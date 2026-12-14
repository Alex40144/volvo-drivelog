// One-off sign-in: prints a Volvo ID link, you sign in, then paste back the URL
// your browser was redirected to. Tokens are saved to data/tokens.json.

import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { authorizeUrl, exchangeCode, loadConfig, makePkce, saveTokens } from "../src/volvo.ts";

const cfg = loadConfig();
const { verifier, challenge } = makePkce();
const state = randomBytes(16).toString("hex");

console.log("\n1. Open this link and sign in with the Volvo ID your car is linked to:\n");
console.log(authorizeUrl(cfg, challenge, state));
console.log(
  "\n2. After signing in, your browser goes to your redirect URI. The page may fail to load;" +
    "\n   that's fine. Copy the full URL from the address bar (it contains ?code=...).\n",
);

const rl = createInterface({ input: process.stdin, output: process.stdout });
const pasted = (await rl.question("Paste the URL here: ")).trim();
rl.close();

const url = new URL(pasted);
const err = url.searchParams.get("error");
if (err) throw new Error(`Volvo ID returned an error: ${err} ${url.searchParams.get("error_description") ?? ""}`);
if (url.searchParams.get("state") !== state) throw new Error("State mismatch; start again.");
const code = url.searchParams.get("code");
if (!code) throw new Error("No ?code= in that URL.");

saveTokens(cfg, await exchangeCode(cfg, code, verifier));
console.log(`\nSigned in. Tokens saved to ${cfg.tokenFile}. Now run: npm run probe`);
