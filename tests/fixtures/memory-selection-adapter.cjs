const fs = require("node:fs");

const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const scenario = input.scenario;
const leaked = Object.prototype.hasOwnProperty.call(scenario, "expected") || Object.prototype.hasOwnProperty.call(scenario, "golden");
process.stdout.write(JSON.stringify({ id: scenario.id, action: leaked ? "INVALID" : "SKIP" }) + "\n");
