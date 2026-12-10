import * as assert from 'assert';
import { test } from '../../harness';
import { findAllCompilerCheckFindings } from '../../../language/checks/compilerChecks';
import { findValueCheckFindings } from '../../../language/checks/valueChecks';
import type { CompilerSymbolLookup } from '../../../language/checks/compilerChecks';
import { GPLParser } from '../../../language/syntax/gplParser';

// ─── 호출 인자·대입 값 꼴 검사 (inbox 2026-11-13/16/17/18/26/30, 12-02 보고) ───

function lines(...l: string[]): string {
    return l.join('\n') + '\n';
}

/** `body` 를 Public Sub 안에 넣고, 선언 `decl` 은 모듈 머리에 둔다. */
function src(body: string[], decl: string[] = []): string {
    return lines('Module M', ...decl, 'Public Sub A()', ...body.map(l => '    ' + l), 'End Sub', 'End Module');
}

function of(content: string, code: string, options?: { splitLengthInCondition?: boolean }) {
    return findValueCheckFindings(content, 'Main.gpl', undefined, options).filter(f => f.code === code);
}

// split-multichar-separator

test('valueChecks: Split 의 두 글자 리터럴 구분자는 warning', () => {
    const f = of(src(['parts = s.Split(", ")']), 'split-multichar-separator');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'warning');
    assert.ok(f[0].message.includes('문서상'));
});

test('valueChecks: Split 의 Const 가 Chr(13) & Chr(10) 이면 warning, 같은 파일 Const 도 풀린다', () => {
    const decl = ['Public Const CR As String = Chr(13)', 'Public Const CRLF As String = CR & Chr(10)', 'Public Const SEP As String = ","'];
    assert.strictEqual(of(src(['x = s.Split(CRLF)'], decl), 'split-multichar-separator').length, 1);
    assert.strictEqual(of(src(['x = s.Split(M.CRLF)'], decl), 'split-multichar-separator').length, 1);
    assert.deepStrictEqual(of(src(['x = s.Split(SEP)', 'y = s.Split(CR)'], decl), 'split-multichar-separator'), []);
});

test('valueChecks: Split 에 한 글자·변수 인자·주석·문자열 안은 내지 않는다', () => {
    assert.deepStrictEqual(of(src(['x = s.Split(",")', 'y = s.Split(sep)', 'z = s.Split(unknownConst)']), 'split-multichar-separator'), []);
    assert.deepStrictEqual(of(src([`' x = s.Split(", ")`, 'Console.WriteLine("s.Split(\\"ab\\")")']), 'split-multichar-separator'), []);
});

test('valueChecks: 다른 파일의 Const 값도 lookup 으로 푼다(CRLF)', () => {
    const lib = GPLParser.parseDocument(lines('Module FND', 'Public Const CRLF As String = Chr(13) & Chr(10)', 'End Module'), 'Lib.gpl');
    const lookup: CompilerSymbolLookup = {
        findAllByName: n => lib.filter(s => s.name.toLowerCase() === n.toLowerCase()),
        isSameCompileUnit: () => true,
    };
    const f = findValueCheckFindings(src(['x = s.Split(FND.CRLF)']), 'Main.gpl', lookup).filter(x => x.code === 'split-multichar-separator');
    assert.strictEqual(f.length, 1);
});

// stream-close-not-in-finally

const STREAM = (tail: string[]) => lines(
    'Module M', 'Public Sub A(path As String)', '    Try',
    '        Dim w As StreamWriter', '        w = New StreamWriter(path)', '        w.Write("x")', '        w.Close()', ...tail,
    '    End Try', 'End Sub', 'End Module');

test('valueChecks: Try 본문에서만 Close 하는 StreamWriter 는 information', () => {
    const f = of(STREAM(['    Catch ex', '        Log(ex)']), 'stream-close-not-in-finally');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'information');
    assert.strictEqual(f[0].line, 4);
    assert.strictEqual(f[0].fix, undefined);
});

test('valueChecks: Catch 나 Finally 에서도 Close 하면 내지 않는다', () => {
    assert.deepStrictEqual(of(STREAM(['    Catch ex', '        w.Close()']), 'stream-close-not-in-finally'), []);
    assert.deepStrictEqual(of(STREAM(['    Finally', '        If Not (w Is Nothing) Then w.Close()']), 'stream-close-not-in-finally'), []);
});

test('valueChecks: Close 가 본문에 없거나 Try 밖에서 연 스트림은 내지 않는다', () => {
    const noClose = lines('Module M', 'Public Sub A()', '    Try', '        r = New StreamReader(p)', '    Catch ex', '    End Try', 'End Sub', 'End Module');
    assert.deepStrictEqual(of(noClose, 'stream-close-not-in-finally'), []);
    const outside = lines('Module M', 'Public Sub A()', '    w = New StreamWriter(p)', '    Try', '        w.Close()', '    Catch ex', '    End Try', 'End Sub', 'End Module');
    assert.deepStrictEqual(of(outside, 'stream-close-not-in-finally'), []);
    const commented = lines('Module M', 'Public Sub A()', '    Try', "        ' w = New StreamWriter(p)", "        ' w.Close()", '    Catch ex', '    End Try', 'End Sub', 'End Module');
    assert.deepStrictEqual(of(commented, 'stream-close-not-in-finally'), []);
});

test('valueChecks: Dim w As New StreamReader 꼴도 잡는다', () => {
    const s = lines('Module M', 'Public Sub A()', '    Try', '        Dim r As New StreamReader(p)', '        r.Close()', '    Catch ex', '    End Try', 'End Sub', 'End Module');
    assert.strictEqual(of(s, 'stream-close-not-in-finally').length, 1);
});

// cstr-on-string

test('valueChecks: String 리터럴·변수·매개변수·필드·함수·PDb(110) 에 CStr 는 warning + 빠른 수정', () => {
    const decl = ['Private m_name As String', 'Public Function Name2() As String', '    Return "a"', 'End Function'];
    const s = lines('Module M', ...decl, 'Public Sub A(p As String)', '    Dim loc As String',
        '    a = CStr("12")', '    b = CStr(loc)', '    c = CStr(p)', '    d = CStr(m_name)', '    e = CStr(Name2())', '    f = CStr(Controller.PDb(110))', 'End Sub', 'End Module');
    const f = of(s, 'cstr-on-string');
    assert.strictEqual(f.length, 6);
    assert.ok(f.every(x => x.severity === 'warning' && x.message.includes('실측')));
    assert.deepStrictEqual(f.map(x => x.fix?.newText), ['"12"', 'loc', 'p', 'm_name', 'Name2()', 'Controller.PDb(110)']);
    assert.ok(f.every(x => x.fix?.title === '불필요한 CStr 제거'));
});

test('valueChecks: 숫자·알 수 없는 형·숫자 DataID·String 으로 섞인 후보에 CStr 는 내지 않는다', () => {
    const s = lines('Module M', 'Public Function Num() As Integer', '    Return 1', 'End Function', 'Public Sub A(p As Integer)', '    Dim n As Double', '    Dim t(2) As String',
        '    a = CStr(n)', '    b = CStr(p)', '    c = CStr(Num())', '    d = CStr(Controller.PDb(2000))', '    e = CStr(t(1))', '    f = CStr(unknown)', '    g = CStr(n & "x")',
        "    h = CStr(\"1\") ' CStr(\"2\")", 'End Sub', 'End Module');
    const f = of(s, 'cstr-on-string');
    assert.strictEqual(f.length, 1); // 주석 앞의 h 줄(리터럴)만
    assert.strictEqual(f[0].line, 14);
});

test('valueChecks: 지역 변수는 그 프로시저 안에서만 — 다른 프로시저의 같은 이름은 영향 없음', () => {
    const s = lines('Module M', 'Public Sub A()', '    Dim x As String', 'End Sub', 'Public Sub B()', '    Dim x As Integer', '    y = CStr(x)', 'End Sub', 'End Module');
    assert.deepStrictEqual(of(s, 'cstr-on-string'), []);
});

// nul-search-argument

test('valueChecks: InStr/IndexOf/Split/Replace 의 찾는 글이 Chr(0) 이면 warning', () => {
    const f = of(src(['a = InStr(1, s, Chr(0))', 'b = s.IndexOf(Chr(0), 0)', 'c = s.Split(Chr(0))', 'd = s.Replace(Chr(0), "")']), 'nul-search-argument');
    assert.strictEqual(f.length, 4);
    assert.ok(f.every(x => x.severity === 'warning' && x.message.includes('추정')));
});

test('valueChecks: Chr(0) 이 찾는 글이 아니거나 다른 값이면 내지 않는다', () => {
    const s = src(['a = InStr(1, Chr(0), "x")', 'b = s.IndexOf(Chr(13), 0)', 'c = s.Replace("a", Chr(0))', `d = InStr(1, s, "Chr(0)") ' InStr(1, s, Chr(0))`]);
    assert.deepStrictEqual(of(s, 'nul-search-argument'), []);
    assert.strictEqual(of(src(['a = InStr(1, s, NUL)'], ['Public Const NUL As String = Chr(0)']), 'nul-search-argument').length, 1);
});

// self-tcp-connect

test('valueChecks: New IPEndPoint 의 루프백·localhost·PDb(420) 주소는 warning', () => {
    const f = of(src(['e = New IPEndPoint("127.0.0.1", 4000)', 'g = New IPEndPoint("localhost", 80)', 'h = New IPEndPoint(Controller.PDb(420), 4000)']), 'self-tcp-connect');
    assert.strictEqual(f.length, 3);
    assert.ok(f[0].message.includes('-1705'));
});

test('valueChecks: 다른 주소·변수 주소·주석은 내지 않는다', () => {
    assert.deepStrictEqual(of(src(['e = New IPEndPoint("192.168.0.2", 4000)', 'g = New IPEndPoint(ip, 80)', `h = 1 ' New IPEndPoint("127.0.0.1", 1)`]), 'self-tcp-connect'), []);
});

// errorcode-out-of-range

test('valueChecks: ErrorCode 대입이 0 이상이거나 절대값 100000 이상이면 warning', () => {
    const decl = ['Public Const BASE As Integer = 2490000'];
    const f = of(src(['ex.ErrorCode = 5', 'ex.ErrorCode = 0', 'ex.ErrorCode = -2494252', 'ex.ErrorCode = -(BASE + 4252)', 'Me.err.ErrorCode = 100000'], decl), 'errorcode-out-of-range');
    assert.strictEqual(f.length, 5);
    assert.ok(f[0].message.includes('-807') && f[0].message.includes('-786'));
    assert.ok(f[2].message.includes('-707') && f[2].message.includes('실측'));
    assert.ok(!f.some(x => x.message.includes('-2000')));
});

test('valueChecks: 정상 범위·알 수 없는 식·비교·주석은 내지 않는다', () => {
    const s = src(['ex.ErrorCode = -786', 'ex.ErrorCode = code', 'ex.ErrorCode = -(Foo + 1)', 'If ex.ErrorCode = 5 Then', 'End If', `ex.ErrorCode = 7 ' ex.ErrorCode = 9`.replace('7', '-7')]);
    assert.deepStrictEqual(of(s, 'errorcode-out-of-range'), []);
});

// device-name-too-long

test('valueChecks: /ROMDISK·/flash 경로의 이름 한 칸이 63자 초과이면 warning', () => {
    const n64 = 'a'.repeat(64);
    const n63 = 'b'.repeat(63);
    const s = src([`p1 = "/ROMDISK/tmp/${n64}.tmp"`, `p2 = "/flash/${n64}"`, `p3 = "/ROMDISK/tmp/${n63}"`, `p4 = "/GPL/${n64}"`, `p5 = "/ROMDISK/tmp/" & name`, `' p6 = "/ROMDISK/${n64}"`]);
    const f = of(s, 'device-name-too-long');
    assert.deepStrictEqual(f.map(x => x.line), [2, 3]);
    assert.ok(f[0].message.includes('추정'));
});

// split-length-in-condition

test('valueChecks: 조건식 안 .Split(...).Length 는 information', () => {
    const s = src(['While c.Split(",").Length < 6', 'End While', 'If c.Split(",").Length = 3 Then x = 1', 'Do Until c.Split(",").Length >= 6', 'Loop']);
    const f = of(s, 'split-length-in-condition');
    assert.strictEqual(f.length, 3);
    assert.strictEqual(f[0].severity, 'information');
});

test('valueChecks: 조건식 밖·배열 변수·Then 뒤·주석은 내지 않고 옵션으로 끈다', () => {
    const s = src(['k = c.Split(",").Length', 'parts = c.Split(",")', 'While k < 6', 'End While', 'If a = 1 Then k = c.Split(",").Length', `If x Then ' c.Split(",").Length`, 'End If']);
    assert.deepStrictEqual(of(s, 'split-length-in-condition'), []);
    assert.deepStrictEqual(of(src(['While c.Split(",").Length < 6', 'End While']), 'split-length-in-condition', { splitLengthInCondition: false }), []);
});

test('valueChecks: findAllCompilerCheckFindings 가 값 검사 결과를 합치고 옵션을 전달한다', () => {
    const s = src(['x = CStr("1")', 'While c.Split(",").Length < 6', 'End While']);
    assert.deepStrictEqual(findAllCompilerCheckFindings(s, 'Main.gpl').map(f => f.code), ['cstr-on-string', 'split-length-in-condition']);
    assert.deepStrictEqual(findAllCompilerCheckFindings(s, 'Main.gpl', undefined, { splitLengthInCondition: false }).map(f => f.code), ['cstr-on-string']);
});
