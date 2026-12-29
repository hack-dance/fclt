import { expect, test } from "bun:test";

// Keep prompt and filesystem mocks out of other audit tests.
function runFlow() {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      String.raw`
 import {mock} from "bun:test";
 const root = "C:\\example\\.ai";
 const path = root+"\\skills\\sample";
 const noop=()=>{};
 const choices=["quarantine","move"];
 mock.module("@clack/prompts",()=>({
 intro:noop,outro:noop,log:{info:noop,warn:noop,success:noop,error:console.error},
 spinner:()=>({start:noop,stop:noop}),cancel:noop,note:noop,text:noop,
 group:()=>({mode:"static",scope:"custom",roots:""}),
 select:()=>choices.shift()??"exit",isCancel:()=>false,multiselect:()=>["0"],
 confirm:({message})=>{console.log(message);return message.startsWith("Proceed");}
 }));
 const paths = await import("../paths");
 mock.module("../paths",()=>({...paths,facultRootDir:()=>root}));
 mock.module("../quarantine",()=>({quarantineItems:()=>({quarantineDir:"saved",manifest:{entries:[{originalPath:path}]}})}));
 mock.module("./static",()=>({runStaticAudit:({from})=>{
 console.log(JSON.stringify(from));
 return {summary:{bySeverity:{}},results:[{type:"skill",item:"sample",path,passed:false,findings:[{severity:"high"}]}]};
 }}));
 mock.module("./suppressions",()=>({loadAuditSuppressions:noop,applyAuditSuppressionsToStaticReport:r=>r,applyAuditSuppressionsToAgentReport:noop,recordAuditSuppressions:noop}));
 const {auditTuiCommand}=await import("./tui");
 await auditTuiCommand(["--from","example","--no-config-from"]);
 `,
    ],
    { cwd: import.meta.dir }
  );
  if (
    result.exitCode !== 0 ||
    !result.stdout.toString().includes("Proceed with quarantine?")
  ) {
    throw new Error(result.stderr.toString() || result.stdout.toString());
  }
  return result.stdout.toString();
}

test("empty custom input keeps the supplied audit roots", () => {
  expect(runFlow()).toContain('["example"]');
});
test("moving Windows canonical paths offers to rebuild the index", () => {
  expect(runFlow()).toContain("Rebuild canonical index.json now?");
});
