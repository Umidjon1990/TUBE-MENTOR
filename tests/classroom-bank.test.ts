import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

test("A single mark survives reload, concurrent starts, a zero and repeated practice", {skip:!process.env.TEST_DATABASE_URL}, async () => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const schema = "exercise_"+randomUUID().replaceAll("-","");
  url.searchParams.set("options","-c search_path="+schema);
  process.env.DATABASE_URL=url.href;
  const {pool} = await import("../server/db");
  const {startPaper,choosePaper,identity,exposure} = await import("../server/classroom-bank");
  const {readFile} = await import("node:fs/promises");
  const group=randomUUID(), lesson=randomUUID(), part=randomUUID();
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    // Set the isolated search path on every new connection, regardless of pg options.
    pool.on("connect",client=>{void client.query("SET search_path TO "+schema)});
    await pool.query("SET search_path TO "+schema);
    await pool.query(`CREATE TABLE users(id varchar PRIMARY KEY);
      CREATE TABLE cls_groups(id uuid PRIMARY KEY);
      CREATE TABLE cls_lessons(id uuid PRIMARY KEY,source_key text);
      CREATE TABLE cls_parts(id uuid PRIMARY KEY,lesson_id uuid);
      CREATE TABLE cls_quizzes(lesson_id uuid PRIMARY KEY,questions jsonb);
      CREATE TABLE cls_quick_quizzes(LIKE cls_quizzes);
      CREATE TABLE cls_attempts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), group_id uuid,user_id varchar,lesson_id uuid,part_id uuid,
      answers jsonb, started_at timestamptz DEFAULT now(),submitted_at timestamptz,layout jsonb, practice boolean NOT NULL DEFAULT false,
      percent integer, effective_percent integer,max_score integer);
      CREATE TABLE cls_quick_attempts(LIKE cls_attempts INCLUDING ALL);
      CREATE TABLE cls_part_attempts(LIKE cls_attempts INCLUDING ALL);
      INSERT INTO cls_lessons VALUES('${lesson}','a1-01');
      INSERT INTO cls_parts VALUES('${part}','${lesson}');
      INSERT INTO cls_attempts(group_id,user_id,lesson_id,submitted_at,effective_percent,layout) VALUES
        ('${group}','old','${lesson}',now(),40,'[]'),('${group}','old','${lesson}',now(),88,'[]'),('${group}','old','${lesson}',NULL,NULL,'[]');`);
    await pool.query(await readFile("migrations/0069_first_attempt.sql","utf8"));
    assert.deepEqual((await pool.query("SELECT max(effective_percent) AS best,count(*)::int AS n FROM cls_attempts WHERE NOT practice")).rows[0],{best:88,n:2});
    assert.equal((await pool.query("SELECT practice FROM cls_attempts WHERE submitted_at IS NULL")).rows[0].practice,true);
    const bank=Array.from({length:20},(_,i)=>({q:"q"+i,options:["A","B"],correct:0,topic:String(i%2)}));
    for (const [kind,target,table] of [["main",lesson,"cls_attempts"],["quick",lesson,"cls_quick_attempts"],["part",part,"cls_part_attempts"]] as const) {
      const start=()=>startPaper(kind,group,target,"u",bank,(_,seen,raw,src)=>{
        const questions=choosePaper(raw,null,seen,src);
        return {questions,layout:questions.map((q,i)=>({q:i,o:[1,0]}))};
      });
      const [one,two]=await Promise.all([start(),start()]);
      assert.equal(one.row.id,two.row.id);
      assert.equal(one.row.practice,false);
      assert.equal(one.questions.length,16);
      assert.equal(one.questions.filter((q:any)=>q.topic==="1").length,8);
      await pool.query(`UPDATE ${table} SET submitted_at=now(),percent=0,effective_percent=0 WHERE id=$1`,[one.row.id]);
      const again=await start();
      assert.equal(again.row.practice,true);
      assert.equal(again.best,0);
      assert.equal(exposure([one.row,again.row]).size,20);
      await pool.query(`UPDATE ${table} SET submitted_at=now() WHERE id=$1`,[again.row.id]);
      assert.equal((await start()).row.practice,true);
    }
    const learning = exposure([{layout:[{q:0,o:[1,0]},{q:1,o:[1,0]}],question_snapshot:bank,answers:[1,0]}]);
    assert(learning.get(identity(bank[1]).version)! < learning.get(identity(bank[0]).version)!);
    const audio=choosePaper(bank,null,new Map(),"b1-08",Array(4).fill({count:5}));
    assert.deepEqual(audio.map(q=>Math.floor(bank.indexOf(q)/5)),Array.from({length:16},(_,i)=>Math.floor(i/4)));
    assert.equal(choosePaper(bank.map(q=>({...q,pool:q.topic})),{"0":2,"1":3},new Map()).length,5);
    assert.notEqual(identity(bank[0]).version,identity({...bank[0],correct:1}).version);
  } finally {
    await pool.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");
    await pool.end();
  }
});
