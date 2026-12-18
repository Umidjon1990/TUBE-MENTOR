import { createHash, randomInt } from "node:crypto";
import { pool } from "./db";

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 32);
// Stable across option shuffles, different for an edited key or explanation.
export function identity(q: any) {
  const id = digest([q.type || "choice", q.q, q.img || null, q.words, q.pairs?.map((p: any) => p.a)]);
  const version = digest([id, q.options, q.correct, q.alts, q.pairs?.map((p: any) => p.b), q.explanation]);
  return { id, version };
}
export const sources = {
  main: ["cls_attempts", "lesson_id", "effective_percent"],
  quick: ["cls_quick_attempts", "lesson_id", "percent"],
  part: ["cls_part_attempts", "part_id", "percent"],
} as const;
export type Kind = keyof typeof sources;
export function unpack(a: any) {
  return { questions: a.layout.q ?? a.question_snapshot ?? a.previous ?? [], layout: a.layout.l ?? a.layout };
}
export function exposure(history: any[]) {
  const seen = new Map<string,number>();
  for (const a of history) {
    const { questions, layout } = unpack(a);
    for (const [i,item] of layout.entries()) {
      const q = questions[item.q];
      if (q) {
        const key = identity(q).version;
        // Newest exposure comes first. At equal frequencies revisit missed
        // vocabulary and multiple-choice items before a correct answer.
        const last = a.answers?.[i];
        const mastered = typeof last==="number" && typeof q.correct==="number" && item.o[last]===q.correct;
        const weight = !seen.has(key) && mastered ? 0.25 : 0;
        seen.set(key,(seen.get(key) || 0)+1+weight);
      }
    }
  }
  return seen;
}

// Course keys remain private. A correction only applies if prompt, answer and all
// distractors still match the reviewed source. Renaming a lesson has no effect.
export function fingerprint(q: any) {
  return digest([q.q.trim(), q.options?.map((v:string)=>v.trim()), q.correct, q.words?.map((v:string)=>v.trim()), q.pairs?.map((p:any)=>[p.a.trim(),p.b.trim()])]);
}

export function paperSize(n: number, source?: string | null) {
  if (/^(a1|b1)-n2$/.test(source || "") && n === 60) return 50;
  return /^(a1|b1)-[0-9]{2}$/.test(source || "") && n >= 5 ? Math.ceil(n * 4 / 5) : n;
}

// Proportional quota per topic and question type, or the configured midterm draw.
// In practice, rotate unseen items first. Keep audio and question order aligned.
export function choosePaper(bank: any[], draw: Record<string,number> | null, seen: Map<string,number>,
                            source?: string, sections?: {count:number}[]) {
  function pick(items: any[], n: number) {
    return items.map(q => ({ q, uses: seen.get(identity(q).version) || 0, tie: randomInt(2 ** 30) }))
      .sort((a,b) => a.uses - b.uses || a.tie - b.tie).slice(0,n).map(x => x.q);
  }
  if (draw) {
    const out = Object.entries(draw).flatMap(([key,n]) => {
      const items = bank.filter(q => q.pool === key);
      if (items.length < n) throw Error("Incomplete question pool");
      return pick(items,n);
    });
    if (!out.length || out.length > 100) throw Error("Invalid paper length");
    return out;
  }
  if (sections) {
    let pos = 0;
    return sections.flatMap(({count}) => {
      const group = bank.slice(pos,pos+count);
      pos+=count;
      const selected = new Set(pick(group,paperSize(count,source)));
      return group.filter(q=>selected.has(q));
    });
  }
  const n = paperSize(bank.length,source);
  if (n === bank.length) return bank;
  const groups = new Map<string,any[]>();
  for (const q of bank) {
    const key = source?.endsWith("-n2") ? q.q.match(/^\d+-dars/)?.[0] : JSON.stringify([q.topic,q.type]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(q);
  }
  const plan = [...groups.values()].map(items=>{
    const exact = n * items.length / bank.length;
    const count = Math.floor(exact);
    const spare = pick(items,items.length);
    return {spare,count,remainder:exact-count,seen:seen.get(identity(spare[count]).version)||0,tie:randomInt(2**30)};
  }).sort((a,b)=>a.seen-b.seen || b.remainder-a.remainder || a.tie-b.tie);
  const left = n-plan.reduce((sum,x)=>sum+x.count,0);
  return plan.flatMap((x,i)=>x.spare.slice(0,x.count+Number(i<left)));
}

// SQL identifiers come only from the fixed sources map. Do not hold a connection
// while checking membership, live lessons or attendance (these use the same pool).
export async function startPaper(kind: Kind, group: string, target: string, uid: string,
    bank: any[], build: (practice: boolean, seen: Map<string,number>, edited: any[], source: string) => {questions: any[], layout: any[], media?: any}) {
  const [table, field, score] = sources[kind];
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[JSON.stringify([kind,group,target,uid])]);
    const params = [group,target,uid];
    const where = `a.group_id=$1 AND a.${field}=$2 AND a.user_id=$3`;
    const previous = kind === "part" ? "" : `, CASE WHEN a.question_snapshot IS NULL THEN
       (SELECT questions FROM cls_previous_banks WHERE lesson_id=a.lesson_id AND kind='${kind}') END AS previous`;
    // Lock before reading the mark. A simultaneous submission either completes first or resumes this paper.
    let row = (await c.query(`SELECT a.*${previous} FROM ${table} a WHERE ${where} AND a.submitted_at IS NULL
      ORDER BY a.practice,a.started_at,a.id LIMIT 1 FOR UPDATE OF a`,params)).rows[0];
    const best = (await c.query(`SELECT max(a.${score})::int AS mark FROM ${table} a
      WHERE ${where} AND a.submitted_at IS NOT NULL AND NOT a.practice`,params)).rows[0].mark;
    const practice = best != null;
    if (row && practice && !row.practice) {
      await c.query(`UPDATE ${table} SET practice=true WHERE id=$1`,[row.id]);
      row.practice=true;
    }
    if (!row) {
      const history = practice ? (await c.query(`SELECT a.layout,a.answers${kind === "part" ? "" : ",a.question_snapshot"}${previous}
        FROM ${table} a WHERE ${where} AND a.submitted_at IS NOT NULL ORDER BY a.submitted_at DESC LIMIT 20`,params)).rows : [];
      const lesson = kind === "part" ? "(SELECT lesson_id FROM cls_parts WHERE id=$1)" : "$1";
      const source = (await c.query(`SELECT source_key FROM cls_lessons WHERE id=${lesson}`,[target])).rows[0]?.source_key;
      const edits = new Map<string,any>();
      if (/^(a1|b1)-([0-9]{2}|n[12])$/.test(source || "")) {
        for (const e of (await c.query("SELECT fingerprint,replacement FROM cls_question_edits WHERE fingerprint=ANY($1::text[])",[bank.map(fingerprint)])).rows)
          edits.set(e.fingerprint,e.replacement);
      }
      const edited = bank.map(q=>{
        const edit = edits.get(fingerprint(q));
        return edit ? {...edit, topic:q.topic ?? edit.topic, pool:q.pool, ...(q.img ? {img:q.img} : {})} : q;
      });
      const {questions,layout,media} = build(practice,exposure(history),edited,source);
      const part = kind === "part";
      const values: any[] = [...params, JSON.stringify(part ? {q:questions,l:layout,media} : layout), layout.length,practice];
      if (!part) values.push(JSON.stringify(questions));
      row = (await c.query(`INSERT INTO ${table}(group_id,${field},user_id,layout,max_score,practice,single_mark${part ? "" : ",question_snapshot"})
        VALUES($1,$2,$3,$4,$5,$6,true${part ? "" : ",$7"}) RETURNING *`,values)).rows[0];
    }
    await c.query("COMMIT");
    const data = unpack(row);
    return { row, layout:data.layout, questions:data.questions.length ? data.questions : bank, best, counted: Number(practice) };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally { c.release(); }
}
