import test from "node:test";
import assert from "node:assert/strict";
import { applyScores, validateRiskFindings } from "../src/review.js";
import { fetchMergeRequestDiffs, fetchMergeRequestNotes } from "../src/gitlab.js";
const finding = { id: "f1", file: "a.js", line_start: 1, severity_hint: "P2", title: "Defect", description: "Trigger causes loss", evidence: "INFERRED a.js:1", suggestion: "Restore validation", confidence: 95 };
test("risk result cannot silently accept malformed or unscoped output", () => {
  for (const input of [{}, {issues:[],inspected:[],limitations:[]}, {issues:[{...finding,evidence:""}],inspected:["a.js"],limitations:[]}]) assert.throws(()=>validateRiskFindings(input));
  validateRiskFindings({issues:[],inspected:["a.js:1 caller contract"],limitations:["Static only"]});
});
test("independent scoring refuses missing, duplicated and foreign scores", () => {
  for (const scores of [[], [{id:"other",confidence:95}], [{id:"f1",confidence:95},{id:"f1",confidence:95}], [{id:"f1",confidence:"95"}]]) assert.throws(()=>applyScores({issues:[finding]},{scores},true));
  assert.equal(applyScores({issues:[finding]},{scores:[{id:"f1",confidence:0,reason:"Disproved by caller"}]},true).issues[0].confidence,0);
});
test("review context paginates diffs and notes instead of silently reviewing only page one", async () => {
  const original=globalThis.fetch;
  const requests=[];
  const pageSize=url=>Number(new URL(url).searchParams.get("per_page"));
  globalThis.fetch=async url=> { requests.push(String(url)); const size=pageSize(url); return new Response(JSON.stringify(new URL(url).searchParams.get("page")==="1" ? Array.from({length:size},(_,id)=>({id})) : [{id:size}])); };
  try {
    const context={serverUrl:"https://gitlab.example",projectId:7,mrIid:1};
    assert.equal((await fetchMergeRequestDiffs(context)).length,31);
    assert.equal((await fetchMergeRequestNotes(context)).length,101);
    assert.equal(requests.length,4);
    assert.ok(requests.filter(u=>u.includes("/diffs")).every(u=>u.includes("per_page=30")));
  } finally { globalThis.fetch=original; }
});

import { validateReviewDiffs } from "../src/review.js";
import { buildContext } from "../src/context.js";
import { validateConfig } from "../src/config.js";
test("empty metadata diffs are valid but actual overflow or unknown completeness is not",()=>{
  const mr={diff_refs:{head_sha:"abc"}};
  for (const d of [{diff:"",renamed_file:true},{diff:"",a_mode:"100644",b_mode:"100755"},{diff:"",new_file:true},{diff:"",new_path:"file.pdf"}]) validateReviewDiffs(mr,[d],{overflow:false});
  for (const state of [{overflow:true},{}]) assert.throws(()=>validateReviewDiffs(mr,[],state));
  assert.throws(()=>validateReviewDiffs(mr,[{too_large:true}],{overflow:false}));
});
test("risk profile defaults to independent scoring and refuses explicit global scoring",()=>{
  const saved={profile:process.env.REVIEW_PROFILE,scoring:process.env.REVIEW_SCORING};
  process.env.REVIEW_PROFILE="risk";delete process.env.REVIEW_SCORING;
  try{
    assert.equal(buildContext().reviewScoring,"agents");
    assert.throws(()=>validateConfig({...buildContext(),dryRun:true,reviewScoring:"global"}),/independent scoring/);
  }finally{
    if(saved.profile===undefined)delete process.env.REVIEW_PROFILE;else process.env.REVIEW_PROFILE=saved.profile;
    if(saved.scoring===undefined)delete process.env.REVIEW_SCORING;else process.env.REVIEW_SCORING=saved.scoring;
  }
});
