// One-off sign-in with Volvo ID. Two ways to run it:
//
//   npm run auth                     interactive: prints a link, then asks you to paste the URL you land on
//   npm run auth -- --start          prints the link and remembers the PKCE verifier in data/pending-auth.json
//   npm run auth -- --finish "<url>" completes the sign-in from the URL you landed on
//
// Tokens are saved to data/tokens.json and refreshed automatically afterwards.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { authorizeUrl, exchangeCode, loadConfig, makePkce, saveTokens } from "../src/volvo.ts";

const PENDING = "data/pending-auth.json";
const cfg = loadConfig();
const args = process.argv.slice(2);

function start(): { verifier: string; state: string } {
  const { verifier, challenge } = makePkce();
  const state = randomBytes(16).toString("hex");
  console.log("\nOpen this link and sign in with the Volvo ID your car is linked to:\n");
  console.log(authorizeUrl(cfg, challenge, state));
  console.log(
    "\nAfterwards your browser goes to your redirect URI. The page may fail to load; that's fine." +
      "\nCopy the full URL from the address bar (it contains ?code=...).\n",
  );
  return { verifier, state };
}

async function finish(pasted: string, verifier: string, state: string) {
  const url = new URL(pasted.trim());
  const err = url.searchParams.get("error");
  if (err) throw new Error(`Volvo ID returned an error: ${err} ${url.searchParams.get("error_description") ?? ""}`);
  if (url.searchParams.get("state") !== state) throw new Error("State mismatch; start the sign-in again.");
  const code = url.searchParams.get("code");
  if (!code) throw new Error("No ?code= in that URL.");
  saveTokens(cfg, await exchangeCode(cfg, code, verifier));
  console.log(`Signed in. Tokens saved to ${cfg.tokenFile}. Now run: npm run probe`);
}

if (args[0] === "--start") {
  const p = start();
  mkdirSync("data", { recursive: true });
  writeFileSync(PENDING, JSON.stringify(p), { mode: 0o600 });
  console.log(`Then run: npm run auth -- --finish "<that URL>"`);
} else if (args[0] === "--finish") {
  if (!args[1]) throw new Error('Usage: npm run auth -- --finish "<url>"');
  if (!existsSync(PENDING)) throw new Error("No pending sign-in. Run: npm run auth -- --start");
  const p = JSON.parse(readFileSync(PENDING, "utf8"));
  await finish(args[1], p.verifier, p.state);
  rmSync(PENDING);
} else {
  const p = start();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const pasted = await rl.question("Paste the URL here: ");
  rl.close();
  await finish(pasted, p.verifier, p.state);
}
