import {expect,test} from "bun:test";
import {chooseOptionalAdapters} from "../lib/optional-adapter-selection.ts";
test("interactive initialization installs the selected protocol; flags and headless runs do not prompt",async()=>{
  let reads=0;
  const question=async()=>{reads++;return "3";};
  expect(await chooseOptionalAdapters({explicit:[],previous:[],interactive:true,question})).toEqual(["qqbot","icqq"]);
  expect(reads).toBe(1);
  expect(await chooseOptionalAdapters({explicit:["icqq"],previous:["qqbot"],interactive:true,question})).toEqual(["qqbot","icqq"]);
  expect(await chooseOptionalAdapters({explicit:[],previous:["icqq"],interactive:false,question})).toEqual(["icqq"]);
  expect(reads).toBe(1);
});
test("blank preserves installed adapters; invalid input repeats and cancellation aborts",async()=>{
  const answers=["invalid",""],previous=["icqq"] as const;
  expect(await chooseOptionalAdapters({explicit:[],previous,interactive:true,question:async()=>answers.shift()!})).toEqual(["icqq"]);
  expect(answers).toHaveLength(0);
  await expect(chooseOptionalAdapters({explicit:[],previous:[],interactive:true,question:async()=>{throw new Error("cancelled");}})).rejects.toThrow("cancelled");
});
