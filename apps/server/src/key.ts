/** Makes an API key from the server's own command line and prints it once. */
import { createApiKey, userByEmail } from "./auth";
import { openDb } from "./db";

const [email, name] = process.argv.slice(2);
if (!email || !name || !process.env.KAISHA_DB) {
  console.error('Usage: KAISHA_DB=<database file> npm run key -w @kaisha/server -- <email> "<what it\'s for>"');
  process.exit(1);
}
const db = openDb(process.env.KAISHA_DB);
const user = userByEmail(db, email);
if (!user) {
  console.error(`Nobody has signed in as ${email} yet`);
  process.exit(1);
}
console.log(createApiKey(db, user.id, name).secret);
