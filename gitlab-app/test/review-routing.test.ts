import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
const approvedCI = "verified review-only router";
process.env.REVIEW_CI_CONFIG_SHA256 = createHash("sha256").update(approvedCI).digest("hex");
process.env.GITLAB_URL="https://gitlab.test";
process.env.GITLAB_TOKEN="test-token";
process.env.WEBHOOK_SECRET="test-secret";
process.env.REVIEW_ONLY="true";
process.env.RATE_LIMITING_ENABLED="false";
process.env.AI_GITLAB_USERNAME="ai";
process.env.LOG_LEVEL="error";
// The model and prompt defaults are asserted below: do not take them from the shell that runs the tests.
for (const name of ["PI_MODEL","OPENCODE_MODEL","AGENT_PROMPT","OPENCODE_AGENT_PROMPT"]) delete process.env[name];
const {default:app}=await import("../src/index");
const payload=(note:string,mr=true)=>({object_kind:"note",project:{id:7,path_with_namespace:"group/repo"},user:{username:"operator"},object_attributes:{id:123,note,discussion_id:"thread"},...(mr?{merge_request:{iid:4,source_branch:"feature"}}:{issue:{iid:2,title:"issue"}})});
const post=(body:any,secret="test-secret")=>app.fetch(new Request("http://localhost/webhook",{method:"POST",headers:{"content-type":"application/json","x-gitlab-event":"Note Hook","x-gitlab-token":secret},body:JSON.stringify(body)}));
test("rejects missing webhook secret and generic/issue requests before external calls",async()=>{
 expect((await post(payload("@ai review"),"wrong")).status).toBe(401);
 const secret=process.env.WEBHOOK_SECRET; delete process.env.WEBHOOK_SECRET;
 expect((await post(payload("@ai review"))).status).toBe(401);
 process.env.WEBHOOK_SECRET=secret;
 for (const b of [payload("@ai fix this"),payload("@ai review",false)]) expect(await (await post(b)).text()).toContain("review-only");
});
test("thread review preserves command and trigger note identity",async()=>{
 const original=globalThis.fetch;
 let submitted:any;
 globalThis.fetch=(async (input:any,init:any)=>{
  const url=String(input);
  if (url.endsWith("/projects/7")) return Response.json({ci_config_path:".gitlab-ci.yml"});
  if (url.includes("/repository/files/")) return new Response(approvedCI);
  if (url.endsWith("/discussions/thread")) return Response.json({notes:[{id:1,body:"Earlier conversation",author:{username:"operator"}},{id:123,body:"@ai review",author:{username:"operator"}}]});
  if(url.endsWith("/pipeline")){submitted=JSON.parse(init.body);return Response.json({id:9,web_url:"https://gitlab.test/p/9"});}
  return Response.json({id:10});
 }) as typeof fetch;
 try {
  expect((await post(payload("@ai REVIEW retry handling"))).status).toBe(200);
  const vars=Object.fromEntries(submitted.variables.map((v:any)=>[v.key,v.value]));
  expect(vars.DIRECT_PROMPT).toBe("REVIEW retry handling");expect(vars.AI_TRIGGER_NOTE_ID).toBe("123");
  expect(vars.OPENCODE_MODEL).toBe("azure/gpt-4.1");
  expect("PI_MODEL" in vars).toBe(false);
 }finally{globalThis.fetch=original;}
});
test("GitLab webhook forwards PI_MODEL alongside OPENCODE_MODEL only when PI_MODEL is configured",async()=>{
 const original=globalThis.fetch;
 const savedPi=process.env.PI_MODEL;
 const savedOc=process.env.OPENCODE_MODEL;
 let submitted:any;
 globalThis.fetch=(async (input:any,init:any)=>{
  const url=String(input);
  if (url.endsWith("/projects/7")) return Response.json({ci_config_path:".gitlab-ci.yml"});
  if (url.includes("/repository/files/")) return new Response(approvedCI);
  if (url.endsWith("/discussions/thread")) return Response.json({notes:[{id:123,body:"@ai review",author:{username:"operator"}}]});
  if(url.endsWith("/pipeline")){submitted=JSON.parse(init.body);return Response.json({id:11,web_url:"https://gitlab.test/p/11"});}
  return Response.json({id:12});
 }) as typeof fetch;
 try {
  process.env.OPENCODE_MODEL="deepseek/deepseek-v4-flash";
  process.env.PI_MODEL="deepseek/deepseek-flash";
  expect((await post(payload("@ai review"))).status).toBe(200);
  const vars=Object.fromEntries(submitted.variables.map((v:any)=>[v.key,v.value]));
  expect(vars.PI_MODEL).toBe("deepseek/deepseek-flash");
  expect(vars.OPENCODE_MODEL).toBe("deepseek/deepseek-v4-flash");
 }finally{
  globalThis.fetch=original;
  if(savedPi===undefined) delete process.env.PI_MODEL; else process.env.PI_MODEL=savedPi;
  if(savedOc===undefined) delete process.env.OPENCODE_MODEL; else process.env.OPENCODE_MODEL=savedOc;
 }
});
test("GitLab pipelines keep OPENCODE_AGENT_PROMPT and gain AGENT_PROMPT only when it is configured",async()=>{
 const original=globalThis.fetch;
 const names=["AGENT_PROMPT","OPENCODE_AGENT_PROMPT"];
 const saved=names.map(name=>[name,process.env[name]] as const);
 let submitted:any;
 globalThis.fetch=(async (input:any,init:any)=>{
  const url=String(input);
  if (url.endsWith("/projects/7")) return Response.json({ci_config_path:".gitlab-ci.yml"});
  if (url.includes("/repository/files/")) return new Response(approvedCI);
  if (url.endsWith("/discussions/thread")) return Response.json({notes:[{id:123,body:"@ai review",author:{username:"operator"}}]});
  if(url.endsWith("/pipeline")){submitted=JSON.parse(init.body);return Response.json({id:13,web_url:"https://gitlab.test/p/13"});}
  return Response.json({id:14});
 }) as typeof fetch;
 const sent=async(env:Record<string,string>)=>{
  for(const name of names) delete process.env[name];
  Object.assign(process.env,env);
  expect((await post(payload("@ai review"))).status).toBe(200);
  return Object.fromEntries(submitted.variables.filter((v:any)=>names.includes(v.key)).map((v:any)=>[v.key,v.value]));
 };
 try {
  // What a webhook configured before AGENT_PROMPT existed sends: unchanged.
  expect(await sent({})).toEqual({OPENCODE_AGENT_PROMPT:""});
  expect(await sent({OPENCODE_AGENT_PROMPT:"old"})).toEqual({OPENCODE_AGENT_PROMPT:"old"});
  // Pinned images read only the old name, so it carries the prompt here too.
  expect(await sent({AGENT_PROMPT:"new"})).toEqual({OPENCODE_AGENT_PROMPT:"new",AGENT_PROMPT:"new"});
  expect(await sent({OPENCODE_AGENT_PROMPT:"old",AGENT_PROMPT:"new"})).toEqual({OPENCODE_AGENT_PROMPT:"old",AGENT_PROMPT:"new"});
 }finally{
  globalThis.fetch=original;
  for(const [name,value] of saved) if(value===undefined) delete process.env[name]; else process.env[name]=value;
 }
});
test("unenrolled and changed CI are refused before a pipeline is created",async()=>{
 const original=globalThis.fetch;
 const calls:string[]=[];
 globalThis.fetch=(async(input:any,init:any)=>{
  const url=String(input);calls.push(url);
  if(url.endsWith("/projects/7"))return Response.json({});
  if(url.includes("/repository/files/"))return new Response("ordinary deployment pipeline");
  return Response.json({id:12});
 }) as typeof fetch;
 try {
  const result=await (await post(payload("@ai review"))).json() as any;
  expect(result.status).toBe("refused");
  expect(calls.some(url=>url.endsWith("/pipeline"))).toBe(false);
  expect(calls.some(url=>url.endsWith("/notes"))).toBe(true);
 }finally{globalThis.fetch=original;}
});
