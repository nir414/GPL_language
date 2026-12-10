/**
 * 호출 인자·대입 값 꼴에 근거한 정적 진단 — 인자의 값/형을 같은 파일(없으면 `lookup` 의 다른 파일)에서 알 수 있을 때만 낸다.
 * vscode 무의존 순수 모듈. 진입점은 `compilerChecks.findAllCompilerCheckFindings` 가 부른다(코드·심각도 표는 그쪽 머리 주석).
 *
 * 근거 구분: "문서상" = Brooks GPL Dictionary, "실측" = 제어기 응답(보고 출처·날짜), "추정" = 원인 미확정.
 * 값을 알 수 없으면(변수 인자·다른 형) 조용히 넘어간다 — 오탐을 줄이는 쪽이 기본이다.
 */

import { GPLParser, GPLSymbol, GPLSymbolKind } from '../syntax/gplParser';
import { buildMappedLines, findStringLiterals, splitCallArgs, toPhysical, trimSpan, MappedLine } from './logicalLines';
import type { CompilerCheckFinding, CompilerSymbolLookup } from './compilerChecks';

export interface ValueCheckOptions {
    /** `split-length-in-condition` 을 낼지(기본 true). */
    splitLengthInCondition?: boolean;
}

const IDENT = '[A-Za-z_]\\w*';
const MAX_EVAL_DEPTH = 6;
/** 문서상 응용용으로 안내된 오류 코드(Throw 문서) — 메시지 권장용. */
const ERRORCODE_ABS_LIMIT = 100000;
/** `/ROMDISK`·`/flash` 이름 한 칸의 실측 한계 — 63자 성공, 64자 -517(2026-11-18 Sample Prep). */
const DEVICE_NAME_MAX = 63;
/** PDb 의 String DataID 중 보고로 확인된 것 — 110(Controller serial, CStr 실측), 420(Local IP address). 숫자 DataID 와 섞이므로 목록으로만 본다. */
const PDB_STRING_IDS = new Set([110, 420]);

// ─── 심볼 환경 ───────────────────────────────────────────────────────────────

class SymbolEnv {
    readonly symbols: GPLSymbol[];
    private readonly procs: GPLSymbol[];

    constructor(content: string, readonly filePath: string, private readonly lookup?: CompilerSymbolLookup) {
        this.symbols = GPLParser.parseDocument(content, filePath, { includeLocals: true, includeParameters: true });
        this.procs = this.symbols.filter(s => !s.isLocal && !s.isParameter && s.endLine !== undefined
            && (s.kind === GPLSymbolKind.Sub || s.kind === GPLSymbolKind.Function || s.kind === GPLSymbolKind.Property));
    }

    /** 줄을 감싸는 가장 안쪽 프로시저. */
    private procAt(line: number): GPLSymbol | undefined {
        let best: GPLSymbol | undefined;
        for (const p of this.procs) {
            if (p.line <= line && (p.endLine as number) >= line && (!best || p.line > best.line)) { best = p; }
        }
        return best;
    }

    /** 그 줄에서 보이는 `name`(`qualifier.name`)의 후보. 지역·매개변수가 있으면 그것만, 아니면 파일 멤버 + 같은 컴파일 단위의 다른 파일. */
    candidates(name: string, qualifier: string | undefined, line: number): GPLSymbol[] {
        const key = name.toLowerCase();
        const q = qualifier?.toLowerCase();
        if (q === undefined) {
            const proc = this.procAt(line);
            if (proc) {
                const locals = this.symbols.filter(s => (s.isLocal || s.isParameter) && s.name.toLowerCase() === key
                    && s.line >= proc.line && s.line <= (proc.endLine as number));
                if (locals.length > 0) { return locals; }
            }
        }
        const inFile = this.symbols.filter(s => !s.isLocal && !s.isParameter && s.name.toLowerCase() === key
            && (q === undefined || (s.module ?? '').toLowerCase() === q));
        const external = this.lookup
            ? this.lookup.findAllByName(name).filter(s => !s.isLocal && !s.isParameter
                && (q === undefined || (s.module ?? '').toLowerCase() === q)
                && s.filePath !== this.filePath && this.lookup!.isSameCompileUnit(s.filePath, this.filePath))
            : [];
        return [...inFile, ...external];
    }

    /** 모든 후보가 같은 문자열 값이면 그 값. */
    constString(name: string, qualifier: string | undefined, line: number, depth: number): string | undefined {
        const found = this.candidates(name, qualifier, line).filter(s => s.kind === GPLSymbolKind.Constant);
        if (found.length === 0 || found.length !== this.candidates(name, qualifier, line).length) { return undefined; }
        let result: string | undefined;
        for (const s of found) {
            const v = s.value === undefined ? undefined : this.evalString(s.value, s.line, depth + 1);
            if (v === undefined || (result !== undefined && v !== result)) { return undefined; }
            result = v;
        }
        return result;
    }

    constNumber(name: string, qualifier: string | undefined, line: number, depth: number): number | undefined {
        const all = this.candidates(name, qualifier, line);
        const found = all.filter(s => s.kind === GPLSymbolKind.Constant);
        if (found.length === 0 || found.length !== all.length) { return undefined; }
        let result: number | undefined;
        for (const s of found) {
            const v = s.value === undefined ? undefined : this.evalNumber(s.value, s.line, depth + 1);
            if (v === undefined || (result !== undefined && v !== result)) { return undefined; }
            result = v;
        }
        return result;
    }

    /** `"a" & Chr(13) & CONST` 꼴의 문자열 식을 값으로 — 모르는 항이 하나라도 있으면 undefined. */
    evalString(expr: string, line: number, depth = 0): string | undefined {
        if (depth > MAX_EVAL_DEPTH) { return undefined; }
        const terms = splitTop(expr.trim(), '&');
        let out = '';
        for (const raw of terms) {
            const t = raw.trim();
            const lit = /^"((?:[^"]|"")*)"$/.exec(t);
            if (lit) { out += lit[1].replace(/""/g, '"'); continue; }
            const chr = /^Chr\s*\((.*)\)$/i.exec(t);
            if (chr) {
                const n = this.evalNumber(chr[1], line, depth + 1);
                if (n === undefined || !Number.isInteger(n) || n < 0 || n > 255) { return undefined; }
                out += String.fromCharCode(n);
                continue;
            }
            const ref = new RegExp(`^(?:(${IDENT})\\s*\\.\\s*)?(${IDENT})$`).exec(t);
            if (!ref) { return undefined; }
            const v = this.constString(ref[2], ref[1], line, depth);
            if (v === undefined) { return undefined; }
            out += v;
        }
        return out;
    }

    /** 리터럴·단항 ±·`+ - *`·괄호·숫자 Const 참조만 — 그 밖은 undefined. */
    evalNumber(expr: string, line: number, depth = 0): number | undefined {
        if (depth > MAX_EVAL_DEPTH) { return undefined; }
        const tokens = expr.match(/&H[0-9A-Fa-f]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+|[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)?|[()+\-*]|\S/g);
        if (!tokens) { return undefined; }
        let pos = 0;
        let failed = false;
        const fail = (): number => { failed = true; return 0; };
        const primary = (): number => {
            const t = tokens[pos++];
            if (t === undefined) { return fail(); }
            if (t === '(') {
                const v = sum();
                if (tokens[pos++] !== ')') { return fail(); }
                return v;
            }
            if (t === '-') { return -primary(); }
            if (t === '+') { return primary(); }
            if (/^&H/i.test(t)) { return parseInt(t.slice(2), 16); }
            if (/^[\d.]/.test(t)) { const n = Number(t); return Number.isNaN(n) ? fail() : n; }
            if (/^[A-Za-z_]/.test(t)) {
                const parts = t.split('.').map(p => p.trim());
                const v = this.constNumber(parts[parts.length - 1], parts.length === 2 ? parts[0] : undefined, line, depth);
                return v === undefined ? fail() : v;
            }
            return fail();
        };
        const product = (): number => {
            let v = primary();
            while (tokens[pos] === '*') { pos++; v *= primary(); }
            return v;
        };
        const sum = (): number => {
            let v = product();
            while (tokens[pos] === '+' || tokens[pos] === '-') { const op = tokens[pos++]; const r = product(); v = op === '+' ? v + r : v - r; }
            return v;
        };
        const value = sum();
        return failed || pos !== tokens.length ? undefined : value;
    }

    /** 이름이 가리키는 변수·상수·필드의 형이 모두 String 인가(후보가 없거나 섞이면 false). */
    isStringVariable(name: string, qualifier: string | undefined, line: number): boolean {
        const found = this.candidates(name, qualifier, line);
        return found.length > 0 && found.every(s => (s.kind === GPLSymbolKind.Variable || s.kind === GPLSymbolKind.Constant)
            && (s.returnType ?? '').toLowerCase() === 'string');
    }

    /** 호출하는 이름이 모두 String 을 돌려주는 Function 인가. */
    isStringFunction(name: string, qualifier: string | undefined, line: number): boolean {
        const found = this.candidates(name, qualifier, line);
        return found.length > 0 && found.every(s => s.kind === GPLSymbolKind.Function && (s.returnType ?? '').toLowerCase() === 'string');
    }

    /** 같은 이름의 사용자 정의 프로시저가 있는가(내장과 이름이 같은 호출을 건드리지 않으려고). */
    definesProcedure(name: string): boolean {
        const key = name.toLowerCase();
        const own = this.symbols.some(s => !s.isLocal && s.name.toLowerCase() === key
            && (s.kind === GPLSymbolKind.Sub || s.kind === GPLSymbolKind.Function));
        return own || (this.lookup?.findAllByName(name).some(s => s.kind === GPLSymbolKind.Sub || s.kind === GPLSymbolKind.Function) ?? false);
    }
}

/** 최상위(문자열·괄호 밖)의 `sep` 로 나눈다. */
function splitTop(text: string, sep: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let inStr = false;
    let from = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"') {
            if (inStr && text[i + 1] === '"') { i++; continue; }
            inStr = !inStr;
        } else if (!inStr) {
            if (ch === '(') { depth++; } else if (ch === ')') { depth--; } else if (ch === sep && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
        }
    }
    out.push(text.slice(from));
    return out;
}

interface Call {
    /** 논리 줄 안의 호출 이름 시작 위치. */
    index: number;
    /** `)` 다음 위치(짝이 없으면 -1). */
    endIndex: number;
    args: { text: string; start: number; end: number }[];
}

/** `re`(여는 괄호까지 맞추는 정규식)에 걸리는 호출과 인자 구간. */
function* callsMatching(ml: MappedLine, re: RegExp): Generator<Call> {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(ml.code)) !== null) {
        const open = m.index + m[0].length - 1;
        const spans = splitCallArgs(ml.code, open);
        const last = spans[spans.length - 1];
        const closed = ml.code[last.end] === ')';
        const args: Call['args'] = [];
        for (const s of spans) {
            const t = trimSpan(ml.text, s);
            if (t) { args.push({ text: ml.text.slice(t.start, t.end), start: t.start, end: t.end }); }
        }
        yield { index: m.index, endIndex: closed ? last.end + 1 : -1, args };
    }
}

function show(text: string): string {
    return JSON.stringify(text).replace(/\\u0000/g, '\\0');
}

// ─── ① Split 의 여러 글자 구분자 ─────────────────────────────────────────────

/**
 * 문서상 `String.Split` 은 구분 식의 첫 글자만 구분자다(GPL_Dictionary/String/split.htm). 값을 알 수 있는 인자(리터럴·`&` 식·Const)가
 * 2글자 이상이면 알린다. 변수 인자는 값을 알 수 없어 내지 않는다.
 */
function checkSplitSeparator(ml: MappedLine, env: SymbolEnv, out: CompilerCheckFinding[]): void {
    if (env.definesProcedure('Split')) { return; }
    for (const call of callsMatching(ml, /\.\s*Split\s*\(/gi)) {
        const arg = call.args[0];
        if (!arg) { continue; }
        const line = ml.segments[0].line;
        const value = env.evalString(arg.text, line);
        if (value === undefined || value.length < 2 || value.includes('\0')) { continue; }
        out.push({
            ...toPhysical(ml, arg.start, arg.end),
            code: 'split-multichar-separator',
            severity: 'warning',
            message: `\`Split\` 의 구분 식이 ${value.length}글자(${show(value)})입니다. 문서상 첫 글자(${show(value[0])})만 구분자로 쓰입니다`
                + '(GPL Dictionary String/split.htm) — 나머지는 조각 앞에 남습니다. 여러 글자로 나누려면 `InStr` 로 찾아 `Mid` 로 자르세요. '
                + '(Sample Prep 보고 2026-11-16: `CRLF` 로 Split 하는 호출 9곳. 이 글자 수의 실기 결과는 미확인)',
        });
    }
}

// ─── ② 스트림을 Catch/Finally 에서 닫지 않음 ─────────────────────────────────

interface TryFrame { bodyMl: MappedLine[]; bodyText: string; tailText: string; inTail: boolean }

const STREAM_OPEN = new RegExp(
    `^\\s*(?:Dim\\s+)?(${IDENT})\\s*(?:As\\s+(?!New\\b)${IDENT}\\s*)?(?:=\\s*|As\\s+)?New\\s+(StreamWriter|StreamReader)\\b`, 'i');

function evaluateTryFrame(frame: TryFrame, out: CompilerCheckFinding[]): void {
    for (const ml of frame.bodyMl) {
        const m = STREAM_OPEN.exec(ml.code);
        if (!m) { continue; }
        // `Dim w As StreamWriter` 만 있는 줄은 New 가 없어 위 정규식에 걸리지 않는다. `As New X` 와 `= New X` 둘 다 받는다.
        const v = m[1];
        const closeRe = new RegExp(`(?<![\\w.])${v}\\s*\\.\\s*Close\\b`, 'i');
        if (!closeRe.test(frame.bodyText) || closeRe.test(frame.tailText)) { continue; }
        const at = ml.code.search(/\bNew\s+Stream(?:Writer|Reader)\b/i);
        out.push({
            ...toPhysical(ml, at, at + 3 + (m[2].length + 1)),
            code: 'stream-close-not-in-finally',
            severity: 'information',
            message: `\`${v}\`(${m[2]})의 \`Close\` 가 Try 본문에만 있고 Catch·Finally 에는 없어 예외 경로에서는 닫히지 않습니다. `
                + '변수 선언을 Try 앞으로 올리고 `Finally` 에서 `If Not (' + v + ' Is Nothing) Then ' + v + '.Close()` 로 닫는 방법이 있습니다. '
                + '(코드 경로 추정, Sample Prep 2026-11-16 — 참조가 사라진 스트림을 런타임이 스스로 닫는지는 미확인)',
        });
    }
}

function checkStreamClose(mapped: readonly MappedLine[], out: CompilerCheckFinding[]): void {
    const stack: TryFrame[] = [];
    for (const ml of mapped) {
        const code = ml.code.trim();
        if (/^(?:Public\s+|Private\s+)?(?:Shared\s+)?(?:Sub|Function|Property)\b/i.test(code) || /^End\s+(?:Sub|Function|Property|Module|Class)\b/i.test(code)) {
            stack.length = 0;
        } else if (/^Try\s*$/i.test(code)) {
            stack.push({ bodyMl: [], bodyText: '', tailText: '', inTail: false });
        } else if (/^End\s+Try\s*$/i.test(code)) {
            const frame = stack.pop();
            if (!frame) { continue; }
            evaluateTryFrame(frame, out);
            const parent = stack[stack.length - 1];
            if (parent) {
                // 안쪽 Try 안의 Close 도 바깥 Try 의 같은 구역에서 일어난 것으로 센다(변수가 바깥에서 열렸을 수 있다).
                if (parent.inTail) { parent.tailText += frame.bodyText + frame.tailText; } else { parent.bodyText += frame.bodyText + frame.tailText; }
            }
        } else if (stack.length > 0) {
            const frame = stack[stack.length - 1];
            if (/^(?:Catch|Finally)\b/i.test(code)) { frame.inTail = true; }
            if (frame.inTail) { frame.tailText += code + '\n'; } else { frame.bodyMl.push(ml); frame.bodyText += code + '\n'; }
        }
    }
}

// ─── ③ String 에 CStr ────────────────────────────────────────────────────────

/** `CStr` 의 인자가 통째로 이미 String 인 식인지 — 알 수 있는 꼴만. */
function isKnownStringExpr(arg: Call['args'][number], ml: MappedLine, env: SymbolEnv, line: number): boolean {
    const text = arg.text;
    const lits = findStringLiterals(ml.text, arg.start, arg.end);
    if (lits.length === 1 && lits[0].start === arg.start && lits[0].end === arg.end) { return true; }
    const ident = new RegExp(`^(?:(${IDENT})\\s*\\.\\s*)?(${IDENT})$`).exec(text);
    if (ident) { return env.isStringVariable(ident[2], ident[1], line); }
    const call = new RegExp(`^(?:(${IDENT})\\s*\\.\\s*)?(${IDENT})\\s*\\(`).exec(text);
    if (!call) { return false; }
    const open = arg.start + call[0].length - 1;
    const spans = splitCallArgs(ml.code, open);
    const close = spans[spans.length - 1].end;
    if (ml.code[close] !== ')' || close !== arg.end - 1) { return false; }
    if (call[1]?.toLowerCase() === 'controller' && call[2].toLowerCase() === 'pdb') {
        const id = /^\s*(\d+)\s*$/.exec(ml.text.slice(open + 1, close));
        return !!id && PDB_STRING_IDS.has(Number(id[1]));
    }
    return env.isStringFunction(call[2], call[1], line);
}

function checkCStrOnString(ml: MappedLine, env: SymbolEnv, out: CompilerCheckFinding[]): void {
    const line = ml.segments[0].line;
    for (const call of callsMatching(ml, /(?<![\w.])CStr\s*\(/gi)) {
        if (call.args.length !== 1 || call.endIndex < 0 || !isKnownStringExpr(call.args[0], ml, env, line)) { continue; }
        const arg = call.args[0];
        const pos = toPhysical(ml, call.index, call.endIndex);
        const single = ml.segments.length === 1;
        out.push({
            ...pos,
            code: 'cstr-on-string',
            severity: 'warning',
            message: '이미 String 인 식에 `CStr` 를 씌웠습니다. 숫자처럼 보이는 앞부분이 숫자로 바뀝니다'
                + '(실측 4.2K5, 2026-11-09 Sample Prep: `CStr(Controller.PDb(110))` 가 "0014FF-02300289" 대신 "14"). `CStr` 를 빼세요.',
            ...(single ? { fix: { title: '불필요한 CStr 제거', newText: arg.text } } : {}),
        });
    }
}

// ─── ④ 검색 인자의 NUL ───────────────────────────────────────────────────────

function checkNulSearchArgument(ml: MappedLine, env: SymbolEnv, out: CompilerCheckFinding[]): void {
    const line = ml.segments[0].line;
    const targets: { re: RegExp; index: (call: Call) => number }[] = [
        { re: /(?<![\w.])InStr\s*\(/gi, index: c => (c.args.length >= 3 ? 2 : 1) },
        { re: /\.\s*(?:IndexOf|Split|Replace)\s*\(/gi, index: () => 0 },
    ];
    for (const t of targets) {
        for (const call of callsMatching(ml, t.re)) {
            const arg = call.args[t.index(call)];
            if (!arg) { continue; }
            const value = env.evalString(arg.text, line);
            if (value === undefined || !value.includes('\0')) { continue; }
            out.push({
                ...toPhysical(ml, arg.start, arg.end),
                code: 'nul-search-argument',
                severity: 'warning',
                message: '찾는 글에 NUL(`Chr(0)`)을 넣었습니다. 검색 함수(`InStr`·`IndexOf`·`Split`·`Replace`)는 NUL 을 찾지 못한다는 보고가 있습니다'
                    + '(실측 4.2K5, LPC 2026-11-30: 받은 줄에서 `Split(Chr(0))` 이 듣지 않았고 `Asc(Mid(s, i, 1))` 로 한 글자씩 훑자 해결; 원인은 C 문자열처럼 NUL 에서 멈춘다는 추정). '
                    + '`Asc` 로 한 글자씩 훑어 거르세요.',
            });
        }
    }
}

// ─── ⑤ 제어기가 자기 자신에게 TCP 접속 ───────────────────────────────────────

function checkSelfTcp(ml: MappedLine, out: CompilerCheckFinding[]): void {
    for (const call of callsMatching(ml, /(?<![\w.])New\s+IPEndPoint\s*\(/gi)) {
        const arg = call.args[0];
        if (!arg) { continue; }
        const lits = findStringLiterals(ml.text, arg.start, arg.end);
        const lit = lits.length === 1 && lits[0].start === arg.start && lits[0].end === arg.end ? lits[0].value.trim().toLowerCase() : undefined;
        const isLoop = lit !== undefined && (lit === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(lit));
        const isOwnIp = /^Controller\s*\.\s*PDb\s*\(\s*420\s*\)$/i.test(ml.code.slice(arg.start, arg.end));
        if (!isLoop && !isOwnIp) { continue; }
        out.push({
            ...toPhysical(ml, arg.start, arg.end),
            code: 'self-tcp-connect',
            severity: 'warning',
            message: '제어기는 자기 자신(루프백·자기 IP)에게 TCP 로 접속할 수 없습니다 — Connect 가 약 77 s 뒤 `-1705 Network timeout` 으로 끝났습니다'
                + '(실측 4.2K5 G1400A, LPC 2026-11-26; 127.0.0.1 과 `Controller.PDb(420)` 모두). 같은 앱 안이면 프로토콜 처리 함수를 직접 부르는 쪽으로 바꾸세요.',
        });
    }
}

// ─── ⑥ Exception.ErrorCode 범위 ──────────────────────────────────────────────

function checkErrorCodeRange(ml: MappedLine, env: SymbolEnv, out: CompilerCheckFinding[]): void {
    const m = new RegExp(`^\\s*${IDENT}(?:\\s*\\.\\s*${IDENT})*\\s*\\.\\s*ErrorCode\\s*=(?!=)\\s*`, 'i').exec(ml.code);
    if (!m) { return; }
    const rhs = trimSpan(ml.text, { start: m[0].length, end: ml.code.length });
    if (!rhs) { return; }
    const value = env.evalNumber(ml.text.slice(rhs.start, rhs.end), ml.segments[0].line);
    if (value === undefined) { return; }
    const recommend = '응용용 코드는 문서상 -786(Project generated error)·-1038(robot) 입니다.';
    let message: string | undefined;
    if (value >= 0) {
        message = `\`ErrorCode\` 를 ${value} 로 두었습니다. 문서상 \`Throw\` 는 음수가 아닌 ErrorCode 면 -807 로 실패합니다`
            + '(GPL Dictionary Exception_Handling/throw.htm). ' + recommend;
    } else if (Math.abs(value) >= ERRORCODE_ABS_LIMIT) {
        message = `\`ErrorCode\` 를 ${value} 로 두었습니다. -2494252 를 넣어 \`Throw\` 하자 -707 Value out-of-range 로 스레드가 Error 로 멈췄고 바깥 Catch 가 잡지 못했습니다`
            + '(실측 4.2K5 G1400A, Sample Prep/Bio 2026-12-02; 정확한 상한은 미확인). ' + recommend;
    }
    if (!message) { return; }
    out.push({ ...toPhysical(ml, rhs.start, rhs.end), code: 'errorcode-out-of-range', severity: 'warning', message });
}

// ─── ⑦ /ROMDISK·/flash 이름 한 칸 길이 ───────────────────────────────────────

function checkDeviceNameLength(ml: MappedLine, out: CompilerCheckFinding[]): void {
    for (const lit of findStringLiterals(ml.text)) {
        if (!/^\/(?:romdisk|flash)\//i.test(lit.value)) { continue; }
        const longest = lit.value.split('/').reduce((a, b) => (b.length > a.length ? b : a), '');
        if (longest.length <= DEVICE_NAME_MAX) { continue; }
        out.push({
            ...toPhysical(ml, lit.start, lit.end),
            code: 'device-name-too-long',
            severity: 'warning',
            message: `경로의 이름 한 칸이 ${longest.length}자입니다. \`/ROMDISK\` 에서 이름 한 칸이 64자부터 \`-517 File path too long\` 이었고 63자는 성공했습니다`
                + '(실측 4.2K5 G2400C, Sample Prep 2026-11-18; 경로 전체가 아니라 이름 길이라는 것은 추정 — 폴더 깊이는 바꿔 보지 않음, `/flash` 는 같은 한계인지 미확인).',
        });
    }
}

// ─── ⑧ 조건식 안의 .Split(...).Length ───────────────────────────────────────

function checkSplitLengthInCondition(ml: MappedLine, out: CompilerCheckFinding[]): void {
    const head = /^\s*(?:ElseIf|If|While|Do\s+While|Do\s+Until)\b/i.exec(ml.code);
    if (!head) { return; }
    const thenAt = ml.code.search(/\bThen\b/i);
    const limit = thenAt >= 0 && /^\s*(?:ElseIf|If)\b/i.test(ml.code) ? thenAt : ml.code.length;
    const region: MappedLine = { ...ml, code: ml.code.slice(0, limit), text: ml.text.slice(0, limit) };
    for (const call of callsMatching(region, /\.\s*Split\s*\(/gi)) {
        if (call.endIndex < 0 || !/^\s*\.\s*Length\b/i.test(ml.code.slice(call.endIndex))) { continue; }
        const end = ml.code.indexOf('Length', call.endIndex) + 'Length'.length;
        out.push({
            ...toPhysical(ml, call.index, end),
            code: 'split-length-in-condition',
            severity: 'information',
            message: '조건식 안의 `.Split(...).Length` 가 기대대로 평가되지 않은 실측 사례가 있습니다'
                + '(4.2K5, Sample Prep 2026-11-13: `While s.Split(",").Length < 6` 이 한 번도 돌지 않음, 원인 미확정·조건식 밖은 미확인). '
                + '배열 변수에 받은 뒤 `.Length` 를 쓰세요.',
        });
    }
}

// ─── 진입점 ──────────────────────────────────────────────────────────────────

/** 호출 인자·대입 값 꼴 검사. 결과 정렬은 호출자가 한다. */
export function findValueCheckFindings(
    content: string, filePath: string, lookup?: CompilerSymbolLookup, options: ValueCheckOptions = {},
): CompilerCheckFinding[] {
    const out: CompilerCheckFinding[] = [];
    const env = new SymbolEnv(content, filePath, lookup);
    const mapped = buildMappedLines(content.split('\n'));
    for (const ml of mapped) {
        if (ml.code.trim() === '') { continue; }
        checkSplitSeparator(ml, env, out);
        checkCStrOnString(ml, env, out);
        checkNulSearchArgument(ml, env, out);
        checkSelfTcp(ml, out);
        checkErrorCodeRange(ml, env, out);
        checkDeviceNameLength(ml, out);
        if (options.splitLengthInCondition !== false) { checkSplitLengthInCondition(ml, out); }
    }
    checkStreamClose(mapped, out);
    return out;
}
