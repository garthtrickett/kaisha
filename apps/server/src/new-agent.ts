/** Adds an agent from the server's own command line and prints its key once. */
import { AgentAccess, UserName } from "@kaisha/protocol";
import { createAgent } from "./agents";
import { userByEmail } from "./auth";
import { openDb } from "./db";

const [email, name, ...access] = process.argv.slice(2);
if (!email || !name || !process.env.KAISHA_DB) {
  console.error("Usage: KAISHA_DB=<database file> npm run agent -w @kaisha/server -- <its person's email> <name> [draft|answer] [email]");
  process.exit(1);
}
const db = openDb(process.env.KAISHA_DB);
const owner = userByEmail(db, email);
if (!owner) {
  console.error(`Nobody has signed in as ${email} yet`);
  process.exit(1);
}
const may = { support: AgentAccess.shape.support.catch("none").parse(access.find((a) => a !== "email")), email: access.includes("email") };
console.log(createAgent(db, owner.id, UserName.parse(name), may).key);
