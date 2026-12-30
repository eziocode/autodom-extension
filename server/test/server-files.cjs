// The files a copy of the server needs, for tests that run one from a folder of their own: all of
// its code. Not update-keys.json: without it a copy takes the unsigned updates a test makes.
const fs = require("fs");
const path = require("path");

const SERVER = path.join(__dirname, "..");
module.exports = fs.readdirSync(SERVER).filter((name) => /\.js$|^package(-lock)?\.json$/.test(name));
