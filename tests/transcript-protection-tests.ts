import { markTranscriptAnalysisFailed } from "../src/transcript/transcript-analysis-metadata";
import { renderFailedTranscriptTemplate } from "../src/transcript/transcript-template";
import { planCompletion, recordingTotals } from "../src/task-center/recording-completion";
import { test } from "node:test";
import assert from "node:assert/strict";
import { TFile } from "./fixtures/transcript-obsidian";
import { TaskCenterStore, createTaskCenterState } from "../src/task-center/task-center-store";
import { finishArchivedMeetingSenseSave, publishMeetingSenseTranscript } from "../src/transcript/meetingsense-workflow";
import { TranscriptService } from "../src/transcript/transcript-service";
import { AnalysisService } from "../src/analysis/analysis-service";
import { TRANSCRIPT_MANAGED_END } from "../src/transcript/transcript-content";
import { parseFormalTranscript } from "../src/evidence/formal-transcript";
import { createDualModelProofreadingSession } from "../src/proofreading/proofreading";
import { createSourceAudioMetadata } from "../src/transcript/transcript-source-metadata";

const result = { text: "这是正式稿。", provider: "unit", model: "model" };
const template = { id: "minutes", name: "会议纪要", version: "1" };
function fixture() {
	const audio = new TFile("meeting.wav");
	const tree = new Map<string, TFile>([[audio.path,audio]]);
	const md = new Map<string,string>();
	const hidden = new Map<string,string>();
	const folders = new Set<string>();
	const adapter = {
		exists: async (path: string) => hidden.has(path) || folders.has(path),
		mkdir: async (path: string) => { folders.add(path); },
		list: async (path: string) => ({ files: [...hidden.keys()].filter(file => file.startsWith(path + "/") && !file.slice(path.length + 1).includes("/")), folders: [] }),
		read: async (path: string) => hidden.get(path)!,
		write: async (path: string,data:string) => { hidden.set(path,data); },
		remove: async (path: string) => { hidden.delete(path); },
		rename: async (from:string,to:string) => { hidden.set(to,hidden.get(from)!); hidden.delete(from); }
	};
	const vault = {
		configDir: ".obsidian",
		adapter,
		getAbstractFileByPath: (path:string) => tree.get(path) ?? null,
		read: async (file:TFile) => md.get(file.path)!,
		cachedRead: async (file:TFile) => md.get(file.path)!,
		create: async (path:string,content:string) => {
			assert.equal(tree.has(path),false);
			const file = new TFile(path);
			md.set(path,content);
			tree.set(path,file);
			return file;
		},
		process: async (file:TFile, update:(text:string)=>string) => {
			const next = update(md.get(file.path)!);
			md.set(file.path,next);
			return next;
		}
	};
	const leaves: unknown[] = [];
	const app = {vault,workspace:{ getLeavesOfType:()=>leaves },fileManager:{ generateMarkdownLink:(file:TFile)=>"[[ "+file.path+" ]]" }};
	const fresh = () => new TranscriptService(app as never,{ outputStrategy:"same-folder", copyLanguage:"zh" } as never);
	const service = fresh();
	const analysis = new AnalysisService(app as never);
	const doc = () => md.get(service.getTranscriptPath(audio as never))!;
	const set = (text:string) => md.set(service.getTranscriptPath(audio as never),text);
	const save = (text:string) => service.writeSuccessTranscript(audio as never,undefined,{...result,text});
	const run = async () => { await service.beginAttempt(audio as never); };
	return { audio:audio as never, md, hidden, vault, service, analysis, fresh, doc, set, save, run, leaves };
}

test("重转不写已有成功稿，失败后仍可从经过校验的私有断点继续", async () => {
	const {audio,service,save,run,doc,set,fresh} = fixture();
	await save(result.text);
	set(doc().replace(result.text,"人工修订") + "\n批注");
	const original = doc();
	const identity = {sourceAudio:createSourceAudioMetadata(audio), provider:result.provider, model:result.model,configurationFingerprint:"v1"};
	const segments = [{index:1,total:2,startSeconds:0,endSeconds:1200,text:"第一段"}];
	await run();
	await service.writeTranscribingTranscript(audio,undefined,result.provider,result.model,segments,undefined,identity);
	assert.equal(doc(),original);
	await service.writeFailedTranscript(audio,undefined,result.provider,result.model,"超时",undefined,segments,undefined,identity);
	assert.equal(doc(),original);
	assert.equal((await fresh().getResumableTranscriptionSegments(audio,identity)).length,1);
	assert.equal((await fresh().getResumableTranscriptionSegments(audio,{...identity,model:"other"})).length,0);
});

test("初稿中断没有永久进行中占位，不会被用作分析或证据",async()=>{
	const {audio,service,analysis,doc}=fixture();
	const file = await service.writeTranscribingTranscript(audio,undefined,result.provider,result.model,[]);
	assert.match(doc(),/status: pending/);
	assert.doesNotMatch(doc(),/音频正在转写/);
	assert.equal(await analysis.readTranscriptText(file,template.id),"");
	assert.equal(parseFormalTranscript(doc()).status,"unsupported");
	await service.writeFailedTranscript(audio,undefined,result.provider,result.model,"超时");
	assert.match(doc(),/status: failed/);
	assert.equal((await service.inspect(audio)).status,"failed");
});

test("改稿归档后可以恢复、撤销，保留 CRLF、自定义嵌套属性、批注与原有分析",async()=>{
	const {service,analysis,audio,save,run,doc,set,fresh}=fixture();
	const file = await save(result.text);
	await analysis.readTranscriptText(file,template.id);
	await analysis.writeAnalysisToTranscript(file,template as never,{...result,text:"重要决定"},"zh");
	assert.equal(await analysis.getAnalysisState(doc(),template as never),"done");
	set((doc().replace("---\n","---\ncustom:\n  status: custom\n  note: 保留\n")+"\n批注\n").replace(/\n/g,"\r\n"));
	await run();
	await save("新正文");
	assert.match(doc(),/ {2}status: custom\r\n {2}note: 保留/);
	assert.match(doc(),/重要决定/);
	assert.equal(await analysis.getAnalysisState(doc(),template as never),"stale");
	assert.doesNotMatch(doc(),/(?<!\r)\n/);
	const state=await fresh().inspect(audio,[template as never]);
	const version=state.history.find(item=>item.kind==="history" && item.restorable);
	assert.ok(version);
	await service.restoreVersion(audio,version.id);
	assert.match(doc(),/这是正式稿。/);
	assert.match(doc(),/批注/);
	assert.equal(await analysis.getAnalysisState(doc(),template as never),"done");
	assert.ok((await service.inspect(audio)).history.some(item=>item.content.includes("新正文")));
});

test("不覆盖人工修订、重复标记及未保存编辑，候选可查看再应用",async()=>{
	const {service,audio,save,run,doc,set}=fixture();
	await save(result.text);
	set(doc().replace(result.text,"人工修订"));
	const old=doc();
	await run();
	await assert.rejects(save("候选稿"),/对照/);
	assert.equal(doc(),old);
	const candidate=(await service.inspect(audio)).history.find(item=>item.kind==="candidate");
	assert.ok(candidate?.restorable);
	await service.restoreVersion(audio,candidate.id);
	assert.match(doc(),/候选稿/);
	assert.ok((await service.inspect(audio)).history.some(item=>item.content.includes("人工修订")));
	await run();
	set(doc()+TRANSCRIPT_MANAGED_END);
	const damaged=doc();
	await assert.rejects(save("不可覆盖"),/对照/);
	assert.equal(doc(),damaged);
});

test("写入前强校验分段完整性和中断状态，晚到结果不会提交",async()=>{
	const {service,audio,save,doc,run}=fixture();
	await save(result.text);
	const old=doc();
	await run();
	await assert.rejects(save(" \n "),/空/);
	await run();
	await assert.rejects(service.writeSuccessTranscript(audio,undefined,{...result,segments:[{index:1,total:2,startSeconds:0,endSeconds:1,text:"部分"}]}),/分段/);
	const controller = new AbortController();
	await service.beginAttempt(audio,controller.signal);
	controller.abort();
	await assert.rejects(save("迟到结果"));
	assert.equal(doc(),old);
});

test("持久化或回读历史失败停止替换，保留候选以供重新保存",async()=>{
	const {service,audio,vault,save,run,doc}=fixture();
	await save(result.text);
	await run();
	const old=doc();
	const read=vault.adapter.read;
	vault.adapter.read=async path=>path.includes("history-")?"{}":read(path);
	await assert.rejects(save("模型已完成"));
	assert.equal(doc(),old);
	vault.adapter.read=read;
	const candidate=(await service.inspect(audio)).history.find(item=>item.kind==="candidate");
	assert.ok(candidate?.restorable);
	await service.restoreVersion(audio,candidate.id);
	assert.match(doc(),/模型已完成/);
});

test("分析提示版本变化并阻止替换已修改的纪要和新稿",async()=>{
	const {analysis,save,run,doc,set}=fixture();
	const file=await save(result.text);
	await analysis.readTranscriptText(file,template.id);
	await analysis.writeAnalysisToTranscript(file,template as never,{...result,text:"原纪要"},"zh");
	await analysis.readTranscriptText(file,template.id);
	set(doc().replace("原纪要","手工纪要"));
	await assert.rejects(analysis.writeAnalysisToTranscript(file,template as never,result,"zh"));
	assert.match(doc(),/手工纪要/);
	await analysis.readTranscriptText(file,template.id);
	await run();
	await save("修订后的正文");
	await assert.rejects(analysis.writeAnalysisToTranscript(file,template as never,result,"zh"));
	assert.match(doc(),/手工纪要/);
});

test("双模型会话与稿件一同恢复，迟到的辅稿不可覆盖新稿",async()=>{
	const {audio,service,doc,save,run}=fixture();
	const session=createDualModelProofreadingSession({sessionId:"one",primary:result,configurationFingerprint:"unit"});
	const file=await service.writeDualModelProofreadingTranscript(audio,undefined,result,session);
	assert.equal((await service.getProofreadingDocument(file,doc()))?.session.sessionId,"one");
	await run();
	await save("新的正文");
	await assert.rejects(service.saveProofreadingSession(file,{...session,status:"ready"}));
	assert.match(doc(),/新的正文/);
	const old=(await service.inspect(audio)).history.find(item=>item.kind==="history" && item.restorable);
	assert.ok(old);
	await service.restoreVersion(audio,old.id);
	assert.equal((await service.getProofreadingDocument(file,doc()))?.session.sessionId,"one");
});

test("保存前冲突阻断，保留当前稿后候选转为历史，重启复查不修改记录",async()=>{
	const {audio,service,doc,set,run,save,fresh,hidden,leaves}=fixture();
	const file=await save(result.text);
	await run();
	leaves.push({view:{file,getMode:()=>"source",editor:{getValue:()=>doc()+"未保存的手工编辑"}}});
	await assert.rejects(save("待核对"),/对照/);
	assert.equal((await service.inspect(audio)).status,"conflict");
	leaves.length=0;
	const before=doc();
	const restarted=fresh();
	const candidate=(await restarted.inspect(audio)).history.find(item=>item.kind==="candidate");
	assert.ok(candidate);
	await restarted.keepCurrentVersion(audio,candidate.id);
	const privateCopy=new Map(hidden);
	const after=await fresh().inspect(audio);
	assert.equal(after.history.some(item=>item.kind==="candidate"),false);
	assert.ok(after.history.some(item=>item.content.includes("待核对")));
	assert.deepEqual(hidden,privateCopy);
	assert.equal(doc(),before);
	await run();
	set(doc().replace(result.text,"临时修订"));
	await assert.rejects(save("另一个候选"),/对照/);
	assert.match(doc(),/临时修订/);
});

test("伪造来源、损坏历史与携带缺口的分段均不得恢复",async()=>{
	const {service,audio,run,save,doc,set,hidden}=fixture();
	await save(result.text);
	await run();
	await save("后一个版本");
	const history=(await service.inspect(audio)).history.find(item=>item.kind==="history");
	assert.ok(history);
	const file=[...hidden.keys()].find(name=>name.endsWith(history.id+".json"));
	assert.ok(file);
	hidden.set(file,hidden.get(file)!.replace("正式稿","篡改稿"));
	assert.ok((await service.inspect(audio)).warnings.some(message=>message.includes("损坏")));
	await assert.rejects(service.restoreVersion(audio,history.id),/不可用/);
	set(doc().replace("source_audio_path: \"meeting.wav\"","source_audio_path: \"meeting.mp3\""));
	await run();
	await assert.rejects(save("错配来源"),/对照/);
	assert.equal((await service.inspect(audio)).status,"conflict");
	assert.match(doc(),/后一个版本/);
});

test("辅助稿断点只归对应会话，校对写入容纳目录属性变化，不覆盖校对区内编辑",async()=>{
	const {audio,service,set,doc,fresh}=fixture();
	const session=createDualModelProofreadingSession({sessionId:"dual",primary:result,configurationFingerprint:"unit"});
	const file=await service.writeDualModelProofreadingTranscript(audio,undefined,result,session);
	const identity={sourceAudio:createSourceAudioMetadata(audio),provider:"unit",model:"secondary",configurationFingerprint:"aux"};
	const segment={index:1,total:2,text:"音频第一段",startSeconds:0,endSeconds:60};
	await service.saveAuxiliaryCheckpoint(audio,session.sessionId,identity,[segment]);
	assert.equal((await fresh().getAuxiliarySegments(audio,"dual",identity)).length,1);
	assert.equal((await fresh().getAuxiliarySegments(audio,"other",identity)).length,0);
	assert.equal((await fresh().getResumableTranscriptionSegments(audio,identity)).length,0);
	set(doc().replace("---\n","---\necho_schema: 1\necho_source_id: src_test\n"));
	const ready=createDualModelProofreadingSession({...session,auxiliary:{...result,text:"这是辅助稿。"},status:"ready"});
	await fresh().saveProofreadingSession(file,ready);
	assert.match(doc(),/echo_source_id: src_test/);
	assert.match(doc(),/这是辅助稿。/);
	assert.equal((await service.getAuxiliarySegments(audio,"dual",identity)).length,0);
	set(doc().replace(TRANSCRIPT_MANAGED_END,"手工批注\n"+TRANSCRIPT_MANAGED_END));
	await assert.rejects(service.saveProofreadingSession(file,ready));
	assert.match(doc(),/手工批注/);
});

test("同正文再次提交不会使模板失效，模板变更和正文实质变化才提醒更新",async()=>{
	const {audio,service,analysis,doc,run,save,set}=fixture();
	const file=await save(result.text);
	await analysis.readTranscriptText(file,template.id);
	await analysis.writeAnalysisToTranscript(file,template as never,{...result,text:"未修改的分析"},"zh");
	const block=doc();
	await run();
	await save(result.text);
	assert.equal((await service.inspect(audio,[template as never])).analyses.minutes,"done");
	assert.equal(await analysis.getAnalysisState(doc(),{...template,version:"2"} as never),"stale");
	set(block.replace(result.text,"新内容"));
	assert.equal(await analysis.getAnalysisState(doc(),template as never),"stale");
	set(block.replace("未修改的分析","用户编辑过的分析"));
	assert.equal(await analysis.getAnalysisState(doc(),template as never),"unverified");
	set(block.replace(/<!-- echo-notes-analysis-revision .+? -->/,""));
	assert.equal(await analysis.getAnalysisState(doc(),template as never),"unverified");
});

test("软质量风险保留原文并提示，缺失或时间倒序阻止替换",async()=>{
	const {audio,service,doc,run,save}=fixture();
	const repeated="下面我们再把今天的重点总结一下。".repeat(3);
	await save(repeated);
	assert.match(doc(),new RegExp(repeated));
	assert.ok((await service.inspect(audio)).warnings.some(message=>message.includes("重复")));
	await run();
	await assert.rejects(service.writeSuccessTranscript(audio,undefined,{...result,utterances:[
		{speakerId:"S1",text:"后",startSeconds:2,endSeconds:3},{speakerId:"S2",text:"前",startSeconds:1,endSeconds:2}
	]}),/时间戳/);
	assert.match(doc(),new RegExp(repeated));
});

test("J1 五场检查只读，恢复、续转、补分析、保存重试后第二次检查零新增请求",async()=>{
	const rows=Array.from({length:5},fixture);
	const [history,tooLong,minutes,interrupted,pending]=rows;
	const templates=[template as never];
	const identity={sourceAudio:createSourceAudioMetadata(interrupted.audio),provider:result.provider,model:result.model,configurationFingerprint:"unit"};
	let asr=0, ai=0;
	const analyze=async (row:ReturnType<typeof fixture>)=>{
		const file=row.service.getTranscriptFile(row.audio)!;
		assert.ok(await row.analysis.readTranscriptText(file,template.id));
		ai++;
		await row.analysis.writeAnalysisToTranscript(file,template as never,{...result,text:"会议决定"},"zh");
	};
	const inspect=async()=>Promise.all(rows.map(async row=>({
		inspection:await row.fresh().inspect(row.audio,templates),busy:false,needsReview:false
	})));
	await history.save("最早保存的成功稿");
	await analyze(history);
	await history.run();
	await history.save("第二版");
	history.set(renderFailedTranscriptTemplate({
		app:{fileManager:{generateMarkdownLink:()=>"[[meeting.wav]]"}} as never,
		audioFile:history.audio,transcriptPath:"meeting.transcript.md",provider:"unit",model:"model",error:"旧错",copyLanguage:"zh"
	}));
	await tooLong.service.writeFailedTranscript(tooLong.audio,undefined,"unit","model","超过时长限制");
	await minutes.save("已成功转写");
	minutes.set(markTranscriptAnalysisFailed(minutes.doc(),{ templateId:template.id,provider:"unit",model:"model",timestamp:"2026-12-12T00:00:00Z",error:"认证失败" }));
	await interrupted.service.writeTranscribingTranscript(interrupted.audio,undefined,"unit","model",
		[{ index:1,total:2,startSeconds:0,endSeconds:1200,text:"第一段" }],undefined,identity);
	const create=pending.vault.create;
	pending.vault.create=async ()=>{throw new Error("模拟磁盘故障");};
	await assert.rejects(pending.save("只需恢复保存"));
	pending.vault.create=create;
	ai=0;
	const initialData=rows.map(row=>[new Map(row.md),new Map(row.hidden)]);
	const initial=await inspect();
	assert.deepEqual(rows.map(row=>[row.md,row.hidden]),initialData);
	assert.deepEqual(recordingTotals(initial),{complete:0,transcripts:1,expected:5,done:0,failed:1,review:2});
	assert.equal(initial[3].inspection.hasCheckpoint,true);
	await history.fresh().restoreVersion(history.audio,initial[0].inspection.history.find(v=>v.restorable)!.id);
	assert.equal(recordingTotals(await inspect()).complete,1);
	await analyze(minutes);
	assert.equal(asr,0);
	assert.equal(recordingTotals(await inspect()).complete,2);
	await pending.fresh().restoreVersion(pending.audio,initial[4].inspection.history.find(v=>v.kind==="candidate")!.id);
	assert.equal(asr,0);
	const firstRun=await inspect();
	for (const [i,row] of rows.entries()) {
		if (!planCompletion(firstRun[i],"transcript").transcribe) continue;
		const prior=await row.fresh().getResumableTranscriptionSegments(row.audio,identity);
		if (i===3) assert.equal(prior.length,1);
		asr+=2-prior.length;
		await row.run();
		await row.save("合并后转写正文");
	}
	assert.equal(asr,3);
	assert.equal(ai,1);
	const ready=await inspect();
	assert.equal(recordingTotals(ready).transcripts,5);
	assert.equal(recordingTotals(ready).complete,2);
	for (const [i,row] of rows.entries()) if (planCompletion(ready[i],"all").minutes.length) await analyze(row);
	assert.equal(ai,4);
	const finalData=rows.map(row=>[new Map(row.md),new Map(row.hidden)]);
	const final=await inspect();
	assert.equal(recordingTotals(final).complete,5);
	assert.ok(final.every(row=>!planCompletion(row,"all").actionable));
	assert.deepEqual(rows.map(row=>[row.md,row.hidden]),finalData);
});

test("未知标记旧稿只保留候选，身份变化和缺尾段均不能提交",async()=>{
	const {audio,service,doc,set,run,save}=fixture();
	await save(result.text);
	set(doc().replace(/^echo_notes_generated_sha256:.*\n/m,""));
	const baseline=doc();
	await run();
	await assert.rejects(save("新转写"),/对照/);
	assert.equal(doc(),baseline);
	await run();
	service.expectDuration(audio,360);
	await assert.rejects(service.writeSuccessTranscript(audio,undefined,{...result,segments:[
		{index:1,total:1,startSeconds:0,endSeconds:180,text:"只有前半段"}
	]}),/时长/);
	assert.equal(doc(),baseline);
	(audio as TFile).stat.mtime++;
	await assert.rejects(save("来源已替换"),/录音已更改/);
	assert.equal(doc(),baseline);
});

test("辅助稿迟到且手工批注已写入时不能更改旧稿或校对数据",async()=>{
	const {audio,service,set,doc,hidden}=fixture();
	const session=createDualModelProofreadingSession({sessionId:"late",primary:result,configurationFingerprint:"unit"});
	const file=await service.writeDualModelProofreadingTranscript(audio,undefined,result,session);
	set(doc().replace(result.text,"人工校对后的主稿"));
	const old=doc();
	const privateCopy=new Map(hidden);
	const ready=createDualModelProofreadingSession({...session,auxiliary:{...result,text:"迟到内容"},status:"ready"});
	await assert.rejects(service.saveProofreadingSession(file,ready));
	assert.equal(doc(),old);
	assert.deepEqual(hidden,privateCopy);
});

test("双模型写入断电后凭准备记录恢复会话，核验成功后不留待处理候选",async()=>{
	const {audio,service,doc,vault,fresh}=fixture();
	const session=createDualModelProofreadingSession({sessionId:"recover",primary:result,configurationFingerprint:"unit"});
	const write=vault.adapter.write;
	vault.adapter.write=async (path,value)=>{
		if (path.includes("proofreading-sessions/")) throw new Error("模拟写入失败");
		return write(path,value);
	};
	await assert.rejects(service.writeDualModelProofreadingTranscript(audio,undefined,result,session));
	vault.adapter.write=write;
	const reboot=fresh();
	const file=reboot.getTranscriptFile(audio)!;
	assert.equal((await reboot.getProofreadingDocument(file,doc()))?.session.sessionId,"recover");
	const candidate=(await reboot.inspect(audio)).history.find(v=>v.kind==="candidate");
	assert.ok(candidate);
	await reboot.restoreVersion(audio,candidate.id);
	assert.equal((await fresh().inspect(audio)).history.some(v=>v.kind==="candidate"),false);
});

test("已验证的用户纪要在显式更新前归档，同期其他模板及正文保持不变",async()=>{
	const {audio,service,analysis,doc,save}=fixture();
	const file=await save(result.text);
	for (const [id,text] of [["minutes","原有纪要"],["actions","待办"],["minutes","新纪要"]]) {
		await analysis.readTranscriptText(file,id);
		await analysis.writeAnalysisToTranscript(file,{...template,id} as never,{...result,text},"zh");
	}
	assert.match(doc(),/新纪要/);
	assert.match(doc(),/待办/);
	assert.doesNotMatch(doc(),/原有纪要/);
	assert.ok((await service.inspect(audio)).history.some(item=>item.content.includes("原有纪要")));
	assert.equal(await analysis.getAnalysisState(doc(),{...template,id:"actions"} as never),"done");
});

test("本地补保存只关联原请求，重复写入失败不复制候选，恢复或保留旧稿后历史不携带确认权限", async () => {
	const { audio, service, vault, doc, run, save, fresh } = fixture();
	await save("最初的正式稿");
	const localTask = {
		protocol: 1 as const, origin: "http://127.0.0.1:18083", clientRequestId: "verified-local-request",
		jobId: "job-1", instanceId: "instance", sourcePath: "meeting.wav", sourceSize: 1234, sourceMtimeMs: 123,
		sourceIdentity: "identity", model: "model", language: "zh", configurationFingerprint: "fp",
		confirmedOffset: 1234, phase: "saving" as const
	};
	const process = vault.process;
	await run();
	vault.process = async () => { throw new Error("模拟磁盘故障"); };
	await assert.rejects(service.writeSuccessTranscript(audio, undefined, {
		...result, provider: "local-openai-compatible", text: "本地新稿", localTask
	}));
	const candidate = (await fresh().inspect(audio)).history.find(item => item.kind === "candidate");
	assert.equal(candidate?.localRequestId, localTask.clientRequestId);
	assert.ok(candidate);
	await assert.rejects(fresh().restoreVersion(audio, candidate.id));
	const pending = (await fresh().inspect(audio)).history.filter(item => item.kind === "candidate");
	assert.deepEqual(pending.map(entry => entry.id), [candidate.id]);
	vault.process = process;
	await fresh().restoreVersion(audio, candidate.id);
	assert.match(doc(), /本地新稿/);
	assert.ok(!doc().includes(localTask.clientRequestId));
	const saved = await fresh().inspect(audio);
	assert.ok(saved.history.every(item => item.kind === "history" && !item.localRequestId));
	assert.equal(planCompletion({ inspection: saved, busy: false, needsReview: false }, "all").review, false);
	await assert.rejects(fresh().restoreVersion(audio, candidate.id));
	await fresh().restoreVersion(audio, saved.history.find(entry => entry.restorable)!.id);
	assert.match(doc(), /最初的正式稿/);
	const restored = await fresh().inspect(audio);
	assert.ok(restored.history.every(item => item.kind === "history" && !item.localRequestId));
	assert.equal(planCompletion({inspection: restored, busy: false, needsReview: false}, "all").review, false);
	await run();
	vault.process = async () => { throw new Error("再次写入失败"); };
	await assert.rejects(service.writeSuccessTranscript(audio, undefined, {
		...result, provider:"local-openai-compatible", text:"另一份本地新稿", localTask:{...localTask, clientRequestId:"other-request"}
	}));
	const other = (await fresh().inspect(audio)).history.find(item => item.kind === "candidate");
	assert.ok(other && other.localRequestId === "other-request");
	await fresh().keepCurrentVersion(audio, other.id);
	assert.ok((await fresh().inspect(audio)).history.every(item => item.kind === "history" && !item.localRequestId));
});

test("MeetingSense 只重试发布同一份已验正文，保留人工修改，禁止把内网稿送入分析", async () => {
	const { audio, vault, service, analysis, doc, set } = fixture();
	const transcript = { provider:"meetingsense", model:"sensevoice-meeting", text:"内部发言",
		utterances: [{ speakerId:"S05", text:"内部发言", startSeconds:0, endSeconds:5 }] };
	const signal = new AbortController().signal;
	await service.beginAttempt(audio,signal);
	const save = await service.prepareMeetingSenseSave(audio,undefined,transcript,() => {});
	const original = vault.create;
	vault.create = async () => { throw new Error("storage full"); };
	await assert.rejects(save(), /storage full/);
	const first = await service.inspect(audio);
	assert.equal(first.history.length, 1);
	await assert.rejects(save(), /storage full/);
	assert.equal((await service.inspect(audio)).history.length, 1);
	vault.create = original;
	const file = await save();
	assert.ok(doc().includes("内部发言"));
	assert.equal((await service.inspect(audio)).history.length, 0);
	await assert.rejects(analysis.readTranscriptText(file), /公司会议稿/);
	await assert.rejects(save());
	await service.beginAttempt(audio, signal);
	const next = await service.prepareMeetingSenseSave(audio, undefined, { ...transcript, text:"二稿", utterances:undefined }, () => {});
	set(doc() + "\n人工备注");
	const before = doc();
	await assert.rejects(next());
	assert.equal(doc(),before);
	assert.equal((await service.inspect(audio)).history.filter(h => h.kind === "candidate").length,1);
});

test("MeetingSense 保留当前稿只结束对应的本地保存重试，不会继续阻拦下次转写", async () => {
	const { audio, service, doc, set, save, run } = fixture();
	await save("初稿");
	await run();
	set(doc() + "\n人工批注");
	const before = doc();
	const tasks = new TaskCenterStore();
	const taskId = "meeting";
	const sessionId = "session";
	tasks.upsertTask({ id: taskId, diagnosticSessionId: sessionId, kind: "transcription", provider: "meetingsense",
		status: "running", stage: "等待结果", targetPath: "meeting.wav", title: "meeting" });
	const result = { provider: "meetingsense", model: "sensevoice-meeting", text: "新稿" };
	await publishMeetingSenseTranscript({
		taskId, sessionId, tasks, transcripts: service, result, audio, diagnostics: { complete: () => undefined } as never,
		request: { revision: "example", isCurrent: () => true, assertCurrent: () => undefined },
		persist: async () => undefined, notify: () => undefined, unloading: () => false,
		onSaved: async () => { assert.fail("Conflicting publication must not notify completion"); }
	});
	const candidate = (await service.inspect(audio)).history.find(item => item.kind === "candidate");
	assert.ok(candidate);
	const pending = tasks.getTask(taskId)?.retry;
	assert.equal(pending?.meetingSenseCandidateId, candidate.id);
	assert.equal(JSON.stringify(createTaskCenterState(tasks.getTasks())).includes(candidate.id), false);
	finishArchivedMeetingSenseSave(tasks, taskId, "other");
	assert.equal(tasks.getTask(taskId)?.status, "paused");
	await service.keepCurrentVersion(audio, candidate.id);
	finishArchivedMeetingSenseSave(tasks, taskId, candidate.id);
	assert.equal(tasks.getTask(taskId)?.status, "cancelled");
	assert.equal(tasks.getTask(taskId)?.meetingSensePhase, undefined);
	assert.equal(await tasks.retryTask(taskId), false);
	await pending?.run();
	assert.equal(doc(), before);
	assert.equal(tasks.getTask(taskId)?.status, "cancelled");
	assert.ok((await service.inspect(audio)).history.every(item => item.kind === "history"));
});

test("MeetingSense 保存前核对请求代次和目标，过期结果不能写入", async () => {
	const { audio, service, doc } = fixture();
	const result = { provider:"meetingsense", model:"sensevoice-meeting", text:"受保护文本" };
	const controller = new AbortController();
	await service.beginAttempt(audio,controller.signal);
	let current = true;
	const save = await service.prepareMeetingSenseSave(audio,undefined,result,() => { if (!current) throw new Error("expired"); });
	current = false;
	await assert.rejects(save(),/expired/);
	assert.equal(doc(),undefined);
	current = true;
	await service.beginAttempt(audio,new AbortController().signal);
	await assert.rejects(save());
	assert.equal(doc(),undefined);
});
