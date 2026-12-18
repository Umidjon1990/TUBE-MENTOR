import { createHmac, timingSafeEqual } from "node:crypto";
import type { Express, Request } from "express";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { ClassError, grade, membership, needGroup, present, requireStaff, route, uuid, questionSchema } from "./classroom";
import { platformKeyMatches } from "./platform-bridge";
import { identity, sources, unpack, type Kind } from "./classroom-bank";

const P = "/api/platform/class";
const user = (req: Request) => String(req.session.userId);
const testKind = z.enum(["main","quick","part"]);
const reportSchema = z.object({
  kind:testKind, attemptId:z.string().uuid(), position:z.number().int().min(0).max(99),
  reason:z.enum(["Kalit xato","Savol noaniq","Bir nechta javob","Matn yoki tarjima","Audio yoki rasm","Boshqa"]),
  comment:z.string().trim().max(600).default(""),
});
function paperQuery(kind:Kind) {
  const [table] = sources[kind];
  if (kind === "part") return `SELECT a.id,a.group_id,a.user_id,a.layout,a.answers,a.practice,a.submitted_at,
    p.lesson_id,p.title AS section,'part' AS kind,NULL::jsonb AS question_snapshot
    FROM ${table} a JOIN cls_parts p ON p.id=a.part_id`;
  return `SELECT a.id,a.group_id,a.user_id,a.layout,a.answers,a.practice,a.submitted_at,
    a.lesson_id,'${kind==="quick"?"Tezkor":"Asosiy"}' AS section,'${kind}' AS kind,
    COALESCE(a.question_snapshot,b.questions) AS question_snapshot
    FROM ${table} a LEFT JOIN cls_previous_banks b ON b.lesson_id=a.lesson_id AND b.kind='${kind}'`;
}

export function summarize(papers:any[]) {
  const items = new Map<string,any>(), topics = new Map<string,any>();
  let skipped=0;
  for(const paper of papers) {
    const {questions,layout} = unpack(paper);
    if (!layout?.length || layout.some((x:any)=>!questions[x.q])) { skipped++; continue; }
    const review = grade(questions,layout,paper.answers ?? []).review;
    review.forEach((r:any,i:number)=>{
      const slot=layout[i], q=questions[slot.q], {id,version}=identity(q);
      const key=JSON.stringify([paper.lesson_id,paper.section,version]);
      if(!items.has(key)) items.set(key,{id,version,section:paper.section,topic:q.topic,question:q.q,students:new Set(),right:0,wrong:0,blank:0,
        options:q.options?.map((text:string,j:number)=>({text,correct:q.correct===j,chosen:0})),answer:r.answer, explanation:r.explanation});
      const v=items.get(key);
      if (v.students.has(paper.user_id)) return;
      v.students.add(paper.user_id);
      const empty = r.chosen == null || (Array.isArray(r.chosen) && !r.chosen.length);
      if (empty) v.blank++;
      else if (r.right) v.right++;
      else v.wrong++;
      if (v.options && typeof r.chosen === "number" && v.options[slot.o[r.chosen]]) v.options[slot.o[r.chosen]].chosen++;
      if (!r.topic) return;
      const tk = paper.lesson_id+"|"+r.topic;
      if(!topics.has(tk)) topics.set(tk,{topic:r.topic,lesson:paper.title,students:new Set(),total:0,wrong:0});
      const t=topics.get(tk);
      t.total++;
      t.students.add(paper.user_id);
      if(!r.right) t.wrong++;
    });
  }
  const metrics = (v:any,total:number) => ({...v,total,students:v.students.size,errorPercent:Math.round(v.wrong*100/total),reexplain:v.students.size>=3 && v.wrong*2>total});
  const byErrors=(a:any,b:any)=>b.errorPercent-a.errorPercent || b.blank-a.blank;
  return { skipped, questions:[...items.values()].map(v=>metrics(v,v.students.size)).sort(byErrors),
    topics:[...topics.values()].map(v=>metrics(v,v.total)).sort(byErrors) };
}

async function firstPapers(group:string,lesson:string|null) {
  const sql = (["main","quick","part"] as const).map(kind=>{
    const [table,target]=sources[kind];
    return `${paperQuery(kind)} JOIN (
       SELECT DISTINCT ON (a.user_id,a.${target}) a.id FROM ${table} a
       ${kind==="part"?"JOIN cls_parts p ON p.id=a.part_id":""}
       JOIN cls_members m ON m.group_id=a.group_id AND m.user_id=a.user_id AND m.status='active'
       JOIN users u ON u.id=a.user_id AND NOT u.is_test
       WHERE a.group_id=$1 AND ($2::uuid IS NULL OR ${kind==="part"?"p":"a"}.lesson_id=$2)
       AND NOT a.practice AND a.submitted_at IS NOT NULL
       ORDER BY a.user_id,a.${target},a.submitted_at,a.started_at,a.id
    ) first_attempt ON first_attempt.id=a.id`;
  }).join(" UNION ALL ");
  return (await pool.query(`SELECT f.*,l.title FROM (${sql}) f JOIN cls_lessons l ON l.id=f.lesson_id`,[group,lesson])).rows;
}

export function registerQuestionReports(app:Express) {
  // Read-only preflight. Never reserve a paper or reveal the answer key here.
  app.get(P+"/groups/:id/paper/:kind/:target",requireAuth,route(async req=>{
    const group=uuid.parse(req.params.id), target=uuid.parse(req.params.target), uid=user(req);
    await membership(group,uid);
    const [table,field,score]=sources[testKind.parse(req.params.kind)];
    const r=(await pool.query(`SELECT max(${score}) FILTER (WHERE NOT practice AND submitted_at IS NOT NULL) AS mark,
      bool_or(submitted_at IS NULL) AS started FROM ${table} WHERE group_id=$1 AND ${field}=$2 AND user_id=$3`,[group,target,uid])).rows[0];
    return {practice:r.mark!=null,mark:r.mark,started:!!r.started};
  }));
  app.post(P+"/question-reports",requireAuth,route(async req=>{
    const b=reportSchema.parse(req.body), uid=user(req);
    const a=(await pool.query(paperQuery(b.kind)+" WHERE a.id=$1 AND a.user_id=$2",[b.attemptId,uid])).rows[0];
    if(!a) throw new ClassError(404,"Urinish topilmadi");
    await membership(a.group_id,uid);
    const {questions,layout}=unpack(a);
    const item=layout[b.position], q=item && questions[item.q];
    if(!q) throw new ClassError(404,"Savol topilmadi");
    const {id,version}=identity(q);
    const shown={...present(questions,[item])[0],order:item.o,section:a.section,practice:a.practice,
      key:grade(questions,[item],[null]).review[0]};
    await pool.query(`INSERT INTO cls_question_reports(group_id,lesson_id,user_id,kind,attempt_id,position,question_id,version,shown,reason,comment)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(kind,attempt_id,position) DO NOTHING`,
      [a.group_id,a.lesson_id,uid,b.kind,b.attemptId,b.position,id,version,JSON.stringify(shown),b.reason,b.comment]);
    return {reported:true};
  }));
  app.get(P+"/groups/:id/question-reports",requireAuth,route(async req=>{
    const id=uuid.parse(req.params.id), uid=user(req);
    await membership(id,uid);
    return {reports:(await pool.query(`SELECT id,position,shown->>'q' AS question,decision,reply,reason FROM cls_question_reports
       WHERE group_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 100`,[id,uid])).rows};
  }));
  app.get(P+"/admin/groups/:id/topics",requireStaff,route(async req=>{
    const id=uuid.parse(req.params.id);
    await needGroup(id,user(req),"view");
    return {topics:summarize(await firstPapers(id,null)).topics};
  }));
  app.get(P+"/admin/groups/:id/questions/:lesson",requireStaff,route(async req=>{
    const id=uuid.parse(req.params.id),lesson=uuid.parse(req.params.lesson);
    const {role}=await needGroup(id,user(req),"view");
    const report=await pool.query(`SELECT id,attempt_id,position,question_id,version,shown,reason,comment,created_at,decision,reply
      FROM cls_question_reports WHERE group_id=$1 AND lesson_id=$2 ORDER BY handled_at NULLS FIRST,created_at DESC`,[id,lesson]);
    return {...summarize(await firstPapers(id,lesson)),reports:report.rows,manage:role!=="assistant"};
  }));
  app.post(P+"/admin/groups/:id/question-reports/:report",requireStaff,route(async req=>{
    const id=uuid.parse(req.params.id),report=uuid.parse(req.params.report),uid=user(req);
    await needGroup(id,uid);
    const {decision,reply}=z.object({decision:z.enum(["Tuzatish kerak","Kalit to‘g‘ri","Ko‘rib chiqildi"]),reply:z.string().trim().min(1).max(800)}).parse(req.body);
    const result=await pool.query(`UPDATE cls_question_reports SET decision=$3,reply=$4,handled_by=$5,handled_at=now()
      WHERE group_id=$1 AND version=(SELECT version FROM cls_question_reports WHERE group_id=$1 AND id=$2) AND handled_at IS NULL`,
      [id,report,decision,reply,uid]);
    if(!result.rowCount) throw new ClassError(409,"Murojaat yopilgan yoki topilmadi");
    return {updated:result.rowCount};
  }));

  // The private publisher sends only reviewed edits. No course re-import, grade change, or deletion.
  app.post("/api/internal/sinfxona-edits",route(async req=>{
    const secret=req.get("x-platform-key"), signature=req.get("x-bank-signature") || "";
    if (!secret || !platformKeyMatches(secret)) throw new ClassError(403,"Xizmat ruxsati yo‘q");
    const expected=createHmac("sha256",secret).update("sinfxona-edits:"+JSON.stringify(req.body)).digest("hex");
    if (!/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(expected),Buffer.from(signature))) throw new ClassError(403,"Imzo noto‘g‘ri");
    const {revision,edits}=z.object({revision:z.number().int().positive(),edits:z.array(z.object({
      fingerprint:z.string().regex(/^[a-f0-9]{32}$/),replacement:questionSchema.and(z.object({supplement:z.array(questionSchema).max(60).optional()})),
    })).min(1).max(4000)}).parse(req.body);
    const result=await pool.query(`INSERT INTO cls_question_edits(fingerprint,replacement,revision)
      SELECT fingerprint,replacement,$2 FROM jsonb_to_recordset($1::jsonb) AS e(fingerprint text,replacement jsonb)
      ON CONFLICT (fingerprint) DO UPDATE SET replacement=EXCLUDED.replacement, revision=EXCLUDED.revision
      WHERE cls_question_edits.revision < EXCLUDED.revision`,[JSON.stringify(edits),revision]);
    return {updated:result.rowCount,revision,received:edits.length};
  }));
}
