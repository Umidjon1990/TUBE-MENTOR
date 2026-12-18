import {createHmac,timingSafeEqual} from "node:crypto";
import type { Express, Request } from "express";
import { z } from "zod";
import { pool } from "./db";
import { requireAuth } from "./auth";
import { platformKeyMatches } from "./platform-bridge";
import { ClassError, grade, membership, needGroup, present, questionSchema, requireStaff, route, uuid } from "./classroom";
import { identity, sources, unpack, type Kind } from "./classroom-bank";

const P = "/api/platform/class";
const user = (req: Request) => String(req.session.userId);

function fromAttempt(kind: Kind) {
  const [table] = sources[kind];
  const part = kind==="part";
  const quiz = kind==="main" ? "cls_quizzes" : "cls_quick_quizzes";
  const fields = part ? "p.title, p.lesson_id, NULL::jsonb AS question_snapshot" :
    `'${kind==="main"?"Asosiy test":"Tezkor topshiriq"}'::text AS title,a.lesson_id,
    COALESCE(a.question_snapshot,b.questions,q.questions) AS question_snapshot`;
  const join = part ? "JOIN cls_parts p ON p.id=a.part_id" :
    `LEFT JOIN cls_previous_banks b ON b.lesson_id=a.lesson_id AND b.kind='${kind}' LEFT JOIN ${quiz} q ON q.lesson_id=a.lesson_id`;
  return {table,fields,join,lesson:part?"p.lesson_id":"a.lesson_id"};
}

function summarize(map: Map<string,any>, a: any) {
  const {layout,questions} = unpack(a);
  for (const [i,l] of layout.entries()) {
    const q = questions[l.q];
    if (!q) continue;
    const {version} = identity(q);
    const chosen = a.answers?.[i] ?? null;
    const review = grade(questions,[l],[chosen]).review[0];
    let item = map.get(version);
    if (!item) {
      item = {version, title:a.title, q:q.q, topic:q.topic, img:q.img,
        key:q.options?.[q.correct] ?? review.answer, explanation:q.explanation,
        options:q.options?.map((label:string,j:number)=>({label,correct:q.correct===j,n:0})),
        total:0, correct:0, blank:0, wrong:0};
      map.set(version,item);
    }
    item.total++;
    if (review.right) item.correct++;
    else if (chosen==null || (Array.isArray(chosen)&&!chosen.length)) item.blank++;
    else item.wrong++;
    if (typeof chosen==="number" && item.options?.[l.o[chosen]]) item.options[l.o[chosen]].n++;
  }
}

export function registerQuestionTools(app: Express) {
  // The private site holds the course bank. Only signed server-to-server imports are
  // accepted here. The browser proxy cannot forward the second, dedicated header.
  app.post("/api/internal/sinfxona-edits",route(async req=>{
    const secret=req.get("x-platform-key");
    if (!secret || !platformKeyMatches(secret)) throw new ClassError(403,"Ruxsat yo‘q");
    const signature = req.get("x-bank-signature") || "";
    const expected = createHmac("sha256",secret).update("sinfxona-edits:"+JSON.stringify(req.body)).digest("hex");
    if (!/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(expected),Buffer.from(signature)))
      throw new ClassError(403,"Ruxsat yo‘q");
    const {revision,edits} = z.object({revision:z.number().int().positive(),edits:z.array(z.object({
      fingerprint:z.string().regex(/^[0-9a-f]{32}$/),replacement:questionSchema
    })).min(1).max(2000)}).parse(req.body);
    await pool.query(`INSERT INTO cls_question_edits(fingerprint,replacement,revision)
      SELECT fingerprint,replacement,$1 FROM jsonb_to_recordset($2::jsonb) AS x(fingerprint text,replacement jsonb)
      ON CONFLICT(fingerprint) DO UPDATE SET replacement=excluded.replacement,revision=excluded.revision
      WHERE cls_question_edits.revision < excluded.revision`,[revision,JSON.stringify(edits)]);
    return {received:edits.length,revision};
  }));
  app.get(P+"/groups/:id/test-status/:kind/:target",requireAuth,route(async req=>{
    const id=uuid.parse(req.params.id), uid=user(req);
    const kind=z.enum(["main","quick","part"]).parse(req.params.kind);
    const [table,field] = sources[kind];
    await membership(id,uid);
    const state=(await pool.query(`SELECT count(*) FILTER(WHERE submitted_at IS NOT NULL AND NOT practice)::int AS marked,
      count(*) FILTER(WHERE submitted_at IS NULL)::int AS opened FROM ${table}
      WHERE group_id=$1 AND user_id=$2 AND ${field}=$3`,[id,uid,uuid.parse(req.params.target)])).rows[0];
    return {practice:state.marked>0, resume:state.opened>0};
  }));
  app.post(P+"/question-reports",requireAuth,route(async req=>{
    const {attemptId,kind,position,reason,comment} = z.object({
      kind:z.enum(["part","quick","main"]),attemptId:uuid,position:z.number().int().min(0).max(119),
      reason:z.enum(["key","unclear","multiple","media","other"]),comment:z.string().trim().max(600).default("")
    }).parse(req.body);
    const uid = user(req);
    const {table,fields,join} = fromAttempt(kind);
    const a = (await pool.query(`SELECT a.group_id,a.layout,${fields} FROM ${table} a ${join} WHERE a.id=$1 AND a.user_id=$2`,[attemptId,uid])).rows[0];
    if (!a) throw new ClassError(404,"Urinish topilmadi");
    await membership(a.group_id,uid);
    const {layout,questions} = unpack(a);
    const l = layout[position], q = questions[l?.q];
    if (!l || !q) throw new ClassError(404,"Savol topilmadi");
    const {id,version} = identity(q);
    const shown = {title:a.title,display:present(questions,[l])[0],key:q.options?.[q.correct] ?? grade(questions,[l],[null]).review[0].answer,explanation:q.explanation};
    await pool.query(`INSERT INTO cls_question_reports(group_id,lesson_id,user_id,kind,attempt_id,position,question_id,version,shown,reason,comment)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(kind,attempt_id,position) DO NOTHING`,
      [a.group_id,a.lesson_id,uid,kind,attemptId,position,id,version,JSON.stringify(shown),reason,comment]);
    return {sent:true};
  }));
  app.get(P+"/admin/groups/:id/question-stats",requireStaff,route(async req=>{
    const groupId=uuid.parse(req.params.id);
    const {group,role}=await needGroup(groupId,user(req),"view");
    const lessons = (await pool.query(`SELECT l.id,l.title,l.position,count(r.id) FILTER(WHERE r.handled_at IS NULL)::int AS pending
      FROM cls_lessons l LEFT JOIN cls_question_reports r ON r.lesson_id=l.id AND r.group_id=$1
      WHERE l.course_id=$2 GROUP BY l.id ORDER BY l.position`,[groupId,group.course_id])).rows;
    const lessonId = req.query.lesson ? uuid.parse(req.query.lesson) : (lessons.find((x:any)=>x.pending) ?? lessons[0])?.id;
    if (!lessonId) return {lessons,items:[],reports:[]};
    if (!lessons.some((l:any)=>l.id===lessonId)) throw new ClassError(404,"Dars topilmadi");
    const reports = (await pool.query(`SELECT id,shown,version,position,reason,comment,created_at,decision,handled_at,reply
      FROM cls_question_reports WHERE group_id=$1 AND lesson_id=$2 ORDER BY (handled_at IS NULL) DESC,created_at DESC`,[groupId,lessonId])).rows;
    const items = new Map<string,any>();
    for (const kind of ["main","quick","part"] as const) {
      const {table,fields,join,lesson}=fromAttempt(kind);
      const unit = sources[kind][1];
      // One observation per student and activity, including for pre-change attempts.
      const rows = (await pool.query(`SELECT DISTINCT ON (a.user_id,a.${unit}) a.layout,a.answers,${fields}
        FROM ${table} a ${join}
        JOIN cls_members m ON m.group_id=a.group_id AND m.user_id=a.user_id AND m.status='active'
        JOIN users u ON u.id=a.user_id AND NOT u.is_test
        WHERE a.group_id=$1 AND ${lesson}=$2 AND a.submitted_at IS NOT NULL AND NOT a.practice
        ORDER BY a.user_id,a.${unit},a.submitted_at,a.id`,[groupId,lessonId])).rows;
      for (const a of rows) summarize(items,a);
    }
    return {lessonId,lessons,reports,manage:role!=="assistant",items:[...items.values()].sort((a,b)=>a.correct/a.total-b.correct/b.total || b.total-a.total)};
  }));
  app.post(P+"/admin/groups/:id/question-reports/:reportId",requireStaff,route(async req=>{
    const id=uuid.parse(req.params.id), uid=user(req);
    await needGroup(id,uid,"manage");
    const {decision,reply} = z.object({decision:z.enum(["confirmed","declined","fixed"]),reply:z.string().trim().min(2).max(600)}).parse(req.body);
    const r=await pool.query(`UPDATE cls_question_reports SET handled_by=$3,handled_at=now(),decision=$4,reply=$5
      WHERE id=$1 AND group_id=$2 AND (handled_at IS NULL OR (decision='confirmed' AND $4='fixed'))`,
      [uuid.parse(req.params.reportId),id,uid,decision,reply]);
    if (!r.rowCount) throw new ClassError(409,"Holat o‘zgargan. Sahifani yangilang.");
    return {ok:true};
  }));
  app.get(P+"/groups/:id/my-question-reports",requireAuth,route(async req=>{
    const groupId=uuid.parse(req.params.id), uid=user(req);
    await membership(groupId,uid);
    const reports=(await pool.query(`SELECT r.id,l.title,r.shown->'display'->>'q' AS q,r.comment,r.created_at,r.decision,r.reply
       FROM cls_question_reports r JOIN cls_lessons l ON l.id=r.lesson_id
       WHERE r.group_id=$1 AND r.user_id=$2 ORDER BY r.created_at DESC LIMIT 100`,[groupId,uid])).rows;
    return {reports};
  }));
}
