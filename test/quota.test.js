import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {speechCost} from "../src/cloud/pricing.js";

test("speech quotes match the per-minute rates and round only at the end",()=>{
  assert.equal(speechCost(60000),46.63);
  assert.equal(speechCost(96000,"economy"),65.824);
  assert.equal(speechCost(1686487),1310.682);
  assert.equal(speechCost(1686487,"economy"),1156.368);
});

function quota(...args) {
  return spawnSync(process.execPath,["scripts/quota.mjs",...args],{encoding:"utf8"});
}

test("offline quota report distinguishes nominal rates from plugin reservations",()=>{
  const result=quota("--minutes","60");
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/10000.*214.*243.*1268.*913.*955/);
  assert.match(result.stdout,/8000.*171.*188.*1000.*645.*677/);
  const dense=quota("--per-image","14.219","--minutes","0");
  assert.match(dense.stdout,/8000.*555.*555.*555/);
  assert.match(quota("--minutes","300").stdout,/8000.*超出.*超出/);
  assert.notEqual(quota("--per-image","0").status,0);
});
