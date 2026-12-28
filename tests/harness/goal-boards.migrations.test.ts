import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Point 4 of the third review: the tables these migrations change are in use, so no lock is held while a table is read through.
const dir = new URL('../../supabase/migrations/', import.meta.url);
const files = readdirSync(dir).filter((f) => /^2026122(8(14|20)|913)\d+_harness_goal/.test(f)).sort().map((name) => ({ name, sql: readFileSync(new URL(name, dir), 'utf8').replace(/--.*$/gm, '') }));

describe('the migrations of the Goal maker', () => {
  it('build and drop an index of a table in use only without a lock, alone in their file', () => {
    expect(files.length).toBeGreaterThan(4);
    for (const { name, sql } of files) {
      const made = [...sql.matchAll(/\bCREATE TABLE (?:IF NOT EXISTS )?([\w.]+)/gi)].map((m) => m[1]);
      for (const [all, on] of sql.matchAll(/\bCREATE (?:UNIQUE )?INDEX (?!CONCURRENTLY)[^;]*? ON ([\w.]+)/gi)) expect(made, `${name}: ${all}`).toContain(on);
      expect(sql, name).not.toMatch(/\bDROP INDEX (?!CONCURRENTLY)/i);
      if (/CONCURRENTLY/i.test(sql)) expect(sql.split(';').filter((s) => s.trim()), name).toHaveLength(1);
    }
  });

  it('check the rows that are there in another file than the one that brings a rule', () => {
    const brings = files.filter(({ sql }) => /ADD CONSTRAINT/i.test(sql));
    expect(brings.length).toBeGreaterThan(0);
    for (const { name, sql } of brings) {
      expect(sql.match(/NOT VALID/gi) ?? [], name).toHaveLength(sql.match(/ADD CONSTRAINT/gi)!.length);
      expect(sql, name).not.toMatch(/VALIDATE CONSTRAINT/i);
    }
    expect(files.filter(({ sql }) => /VALIDATE CONSTRAINT/i.test(sql))).not.toHaveLength(0);
  });
});
