/**
 * 모듈 이름 없이 쓴 Public 항목이 둘 이상의 다른 모듈에 있을 때의 `-772 Ambiguous Public reference` 경고. vscode 무의존 순수 모듈.
 * 진입점은 `compilerChecks.findCompilerCheckFindings` 가 부른다.
 *
 * 근거 — 실측(GPL 4.2K5, Bio 보고 2026-12-07): 모듈 LRL 의 클래스 안에서 `HomeMode = HOME_NEG_LIMIT` 처럼 모듈 이름 없이 쓴 이름이
 * 다른 두 모듈(LRS, DAX)에 같은 이름 Public 상수로 있으면 컴파일 `-772 Ambiguous Public reference`, `LRS.HOME_NEG_LIMIT` 로 한정하면 통과.
 * 문서상 Public 모듈 항목은 이름이 유일하면 `Mod.` 를 생략할 수 있다(modules.htm) — 유일하지 않으면 제어기가 거부한다.
 *
 * 판정은 **확정할 수 없으면 뺀다**: 현재 파일에 같은 이름의 선언(지역·매개변수·멤버·모듈·클래스)이 하나라도 있거나, 감싸는 모듈의
 * 다른 파일 정의·감싸는 클래스(바깥 클래스 포함) 멤버가 같은 이름이면 알리지 않는다. 점 뒤 이름·선언 머리·타입 자리(`As`/`New`)는 보지 않는다.
 * 후보는 같은 컴파일 단위에서 다른 모듈에 직속으로 선언된 변수·상수·프로시저(`moduleDependencies.visibleFromOtherModule` 이 정한 보이는 것)다.
 * 이름 해석은 정의 이동·Requires 헤더와 같은 규칙(`enclosingModuleName`/`enclosingClassName`)을 쓴다.
 */
import { GPLParser, GPLSymbol, GPLSymbolKind } from '../syntax/gplParser';
import { isGplReservedWord } from '../syntax/gplReservedWords';
import { isGplBuiltinClassName } from '../dictionary/gplBuiltins';
import { enclosingClassName, enclosingModuleName } from '../analysis/receiverType';
import { visibleFromOtherModule } from '../analysis/moduleDependencies';
import { normalizePathKey } from '../../util/pathKey';
import { buildMappedLines, toPhysical } from './logicalLines';
import type { CompilerCheckFinding, CompilerSymbolLookup } from './compilerChecks';

const IDENT_RE = /(?<![\w.])[A-Za-z_]\w*/g;
/** 이 키워드 바로 뒤의 이름은 선언 이름이거나 타입 자리다. */
const DECLARATION_PRECEDERS = new Set([
    'dim', 'const', 'sub', 'function', 'property', 'class', 'module', 'as', 'new', 'inherits', 'implements', 'delegate',
    'public', 'private', 'shared', 'byval', 'byref', 'optional', 'paramarray', 'enum', 'event', 'readonly', 'static',
    'goto', 'handles', 'catch',
]);

const lower = (s: string): string => s.toLowerCase();

export function findAmbiguousPublicFindings(content: string, filePath: string, lookup?: CompilerSymbolLookup): CompilerCheckFinding[] {
    if (!lookup) { return []; }
    const fileKey = normalizePathKey(filePath);
    const symbols = GPLParser.parseDocument(content, filePath, { includeLocals: true, includeParameters: true });
    const fileNames = new Set(symbols.map(s => lower(s.name)));
    const modules = symbols.filter(s => s.kind === GPLSymbolKind.Module).sort((a, b) => a.line - b.line);
    const classes = symbols.filter(s => s.kind === GPLSymbolKind.Class && !s.isLocal);
    const moduleAt = (line: number): string | undefined => {
        let m: GPLSymbol | undefined;
        for (const c of modules) { if (c.line <= line) { m = c; } }
        return m?.name;
    };
    const classChainAt = (line: number): Set<string> => {
        const out = new Set<string>();
        let cur: GPLSymbol | undefined = classes
            .filter(c => c.line <= line && (c.endLine ?? Number.MAX_SAFE_INTEGER) >= line).sort((a, b) => b.line - a.line)[0];
        for (let depth = 0; cur && depth < 10; depth++) {
            out.add(lower(cur.name));
            const parent: string | undefined = cur.parentClassName;
            const from: number = cur.line;
            cur = parent ? classes.find(c => lower(c.name) === lower(parent) && c.line < from) : undefined;
        }
        return out;
    };

    // 이름 → 판정 재료. 인덱스는 이름마다 한 번만 묻는다(같은 이름이 파일 안에서 여러 번 나온다).
    interface Resolved { candidates: GPLSymbol[]; ownerModules: string[]; classMemberOf: Set<string> }
    const memo = new Map<string, Resolved>();
    const resolve = (name: string): Resolved => {
        const key = lower(name);
        let r = memo.get(key);
        if (r) { return r; }
        const all = lookup.findAllByName(name).filter(s => !s.isLocal && !s.isParameter
            && normalizePathKey(s.filePath) !== fileKey && lookup.isSameCompileUnit(s.filePath, filePath));
        const classMemberOf = new Set(all.filter(s => enclosingClassName(s) !== undefined && s.kind !== GPLSymbolKind.Class)
            .map(s => lower(enclosingClassName(s)!)));
        const candidates = all.filter(s => enclosingClassName(s) === undefined
            && enclosingModuleName(s) !== undefined
            && s.kind !== GPLSymbolKind.Module && s.kind !== GPLSymbolKind.Class && s.kind !== GPLSymbolKind.Delegate
            && visibleFromOtherModule(s));
        const ownerModules = [...new Map(candidates.map(s => [lower(enclosingModuleName(s)!), enclosingModuleName(s)!])).values()];
        r = { candidates, ownerModules, classMemberOf };
        memo.set(key, r);
        return r;
    };

    const out: CompilerCheckFinding[] = [];
    for (const ml of buildMappedLines(content.split('\n'))) {
        if (!ml.code.trim()) { continue; }
        IDENT_RE.lastIndex = 0;
        for (let m = IDENT_RE.exec(ml.code); m; m = IDENT_RE.exec(ml.code)) {
            const name = m[0];
            const before = ml.code.slice(0, m.index).trimEnd();
            if (before.endsWith('.')) { continue; } // 점 뒤 멤버(`LRS.X`, `With` 의 `.X`)
            const prev = /([A-Za-z_]\w*)$/.exec(before)?.[1];
            if (prev && DECLARATION_PRECEDERS.has(lower(prev))) { continue; }
            if (/^\s*:(?!=)/.test(ml.code.slice(m.index + name.length)) && !before) { continue; } // 줄 머리 라벨
            if (fileNames.has(lower(name)) || isGplReservedWord(name) || isGplBuiltinClassName(name)) { continue; }
            const r = resolve(name);
            if (r.ownerModules.length < 2) { continue; }
            const line = toPhysical(ml, m.index, m.index + name.length).line;
            const here = moduleAt(line);
            if (here && r.ownerModules.some(o => lower(o) === lower(here))) { continue; } // 감싸는 모듈(다른 파일)의 멤버
            const chain = classChainAt(line);
            if ([...chain].some(c => r.classMemberOf.has(c))) { continue; } // 감싸는 클래스의 멤버
            const owners = [...r.ownerModules].sort((a, b) => a.localeCompare(b));
            const span = toPhysical(ml, m.index, m.index + name.length);
            out.push({
                ...span,
                code: 'ambiguous-public-reference',
                severity: 'warning',
                message: `\`${name}\` 은(는) 모듈 ${owners.join(', ')} 에 모두 Public 으로 있어 모듈 이름 없이 쓰면 제어기가 Compile \`-772 Ambiguous Public reference\` 로 거부합니다`
                    + '(실측 GPL 4.2K5, 2026-12-07 Bio 보고). `모듈.이름` 으로 한정하세요.',
                fixes: owners.map(o => ({ title: `${o}.${name} 로 한정`, newText: `${o}.${name}` })),
            });
        }
    }
    return out;
}
