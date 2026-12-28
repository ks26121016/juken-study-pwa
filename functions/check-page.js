"use strict";
const fs = require("node:fs");
const vm = require("node:vm");

const html = fs.readFileSync("preview/gacha-production/index.html", "utf8");
const blocks = [...html.matchAll(/<script(?:\\s[^>]*)?>([\\s\\S]*?)<\\/script>/gi)]
  .map(match => match[1])
  .filter(source => source.trim());
if (blocks.length !== 1) {
  throw new Error(`Expected one inline application script, found ${blocks.length}`);
}
new vm.Script(blocks[0], { filename: "gacha-production-inline.js" });
console.log("Gacha production page JavaScript syntax OK");
