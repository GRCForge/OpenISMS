#!/usr/bin/env node
'use strict';

/**
 * Guards three UI rules that are easy to break again by copying old markup:
 *
 *   1. No text below 12px: neither Tailwind arbitrary sizes (text-[10px]) nor a
 *      numeric fontSize in charts. `text-xs` is the smallest size.
 *   2. No browser dialogs: confirm()/alert() of the browser are replaced by
 *      useConfirm() (contexts/ConfirmContext.tsx) and toasts.
 *   3. Every confirm() from useConfirm() is awaited. It returns a promise, and
 *      `if (!confirm(…)) return;` without await would delete without asking.
 *
 * A line that has to deviate carries the comment `ui-check-ignore: <reason>`.
 *
 * Run: node scripts/check-ui.js
 */

const fs = require('fs');
const path = require('path');

const MIN_PX = 12;
const SRC = path.join(__dirname, '..', 'frontend', 'src');

function* sourceFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (/\.tsx?$/.test(entry.name)) yield full;
  }
}

/** Problems of one file as [line number, message]. */
function checkSource(source) {
  const problems = [];
  const usesHook = /\buseConfirm\(\)/.test(source);
  source.split('\n').forEach((line, i) => {
    if (line.includes('ui-check-ignore:')) return;
    const report = (message) => problems.push([i + 1, message]);
    for (const m of line.matchAll(/\btext-\[(\d+(?:\.\d+)?)(px|rem)\]/g)) {
      const px = Number(m[1]) * (m[2] === 'rem' ? 16 : 1);
      if (px < MIN_PX) report(`${m[0]} is below ${MIN_PX}px, use text-xs`);
    }
    for (const m of line.matchAll(/\bfontSize(?:=\{|:\s*)(\d+(?:\.\d+)?)\b/g)) {
      if (Number(m[1]) < MIN_PX) report(`fontSize ${m[1]} is below ${MIN_PX}px`);
    }
    const code = line.replace(/\/\/.*$/, '').replace(/`[^`]*`|'[^']*'|"[^"]*"/g, "''");
    if (/^\s*(\*|\/\*)/.test(line)) return;
    if (/\bwindow\.(confirm|alert)\(/.test(code) || /(?<![\w.])alert\(/.test(code)) report('browser dialog, use useConfirm() or a toast');
    for (const m of code.matchAll(/(?<![\w.])confirm\(/g)) {
      if (!usesHook) report('browser confirm(), use useConfirm()');
      else if (!/\bawait\s+$/.test(code.slice(0, m.index)) && !/\breturn\s+$|=>\s*$/.test(code.slice(0, m.index))) report('confirm() without await always counts as confirmed');
    }
  });
  return problems;
}

function selfTest() {
  const bad = [
    '<p className="text-[10px]">', '<XAxis tick={{ fontSize: 10 }} />', "if (!confirm(t('x'))) return;",
    'window.confirm(text)', "alert('x')", 'const confirm = useConfirm(); if (!confirm({})) return;',
  ];
  const good = [
    '<p className="text-xs">', '<p className="text-[13px]">', 'const confirm = useConfirm(); if (!(await confirm({}))) return;',
    '<p className="text-[10px]"> {/* ui-check-ignore: decoration */}', '// text in confirm() is a comment', "t('alert.saveError')",
  ];
  for (const s of bad) if (!checkSource(s).length) throw new Error(`self-test: not detected: ${s}`);
  for (const s of good) if (checkSource(s).length) throw new Error(`self-test: false alarm: ${s}`);
}

selfTest();
let files = 0;
let failed = 0;
for (const file of sourceFiles(SRC)) {
  files++;
  for (const [line, message] of checkSource(fs.readFileSync(file, 'utf8'))) {
    failed++;
    console.error(`✗ ${path.relative(path.join(__dirname, '..'), file)}:${line} — ${message}`);
  }
}
if (failed) {
  console.error(`\n${failed} problem(s) in ${files} files.`);
  process.exit(1);
}
console.log(`✓ UI rules hold in ${files} files (text size, dialogs, awaited confirmations).`);
