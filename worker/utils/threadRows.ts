// 원본 행을 웹 화면 행으로 바꾸는 순수 함수 모음.
// DB에 의존하지 않는다 (worker/utils/sessionThread.ts가 조회해서 넘긴다).

export interface ThreadRow {
    id: string;
    seq: number;
    role: string;
    kind: string;
    body: string;
    createdAt: string | null;
}

export interface RawMessageInput {
    id: string;
    type: string;
    timeCreated: number;
    data: string;
}

export interface RawPartInput {
    messageId: string;
    data: string;
}

// 화면에 보이는 행 기준 상한. 세션이 짧으면 그보다 적게 나온다.
export const DISPLAY_LIMIT = 200;
// 표시 행 200개를 채우려고 훑는 원본 행 상한. 오래된 inline content까지
// 한 번에 읽지 않도록 작게 유지한다 (원본이 수 MB가 될 수 있다).
export const RAW_LIMIT = 400;
const TEXT_CAP = 8000;

interface ToolBlock {
    type?: string;
    text?: string;
    name?: string;
    state?: {
        input?: Record<string, unknown>;
        content?: { type?: string; text?: string }[];
    };
}

export interface MessageJson {
    metadata?: { displayText?: unknown };
    text?: unknown;
    content?: ToolBlock[];
    summary?: unknown;
}

export function parseJson<T>(raw: string): T | null {
    try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === "object" ? (parsed as T) : null;
    } catch {
        return null;
    }
}

function textOf(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function cap(text: string, limit = TEXT_CAP): string {
    return text.length > limit ? `${text.slice(0, limit)}…[truncated]` : text;
}

// daemon/src/tools.ts와 같은 규칙. worker에서는 daemon 코드를 import할 수 없다.
function formatToolExit(name: string, outputText: string): string | null {
    if (name !== "bash" && name !== "shell") {
        return null;
    }
    const match = outputText.match(/[Ee]xited with code (\d+)|Command exited with code (\d+)/);
    if (match) {
        return match[1] === "0" || match[2] === "0" ? "✓" : `✗ code ${match[1] ?? match[2]}`;
    }
    if (outputText.includes("notified automatically")) {
        return "…bg";
    }
    if (outputText.includes("SIGTERM")) {
        return "✗ killed";
    }
    return null;
}

// 웹 ToolRow가 파싱하는 모양({tool,input,...})으로 만든다. payload는 잘라낸다.
function toolEnvelope(block: ToolBlock): string | null {
    const name = typeof block.name === "string" && block.name.length > 0 ? block.name : "tool";
    const state = block.state ?? {};
    const raw = state.input && typeof state.input === "object" ? state.input : {};
    const outputs = Array.isArray(state.content) ? state.content : [];
    const texts = outputs.filter((output) => output.type === "text").map((output) => output.text ?? "");
    const exit = formatToolExit(name, texts.join("\n"));
    const hasImage = outputs.some((output) => output.type === "file");

    const kept: Record<string, unknown> = {};
    const stripped: string[] = [];
    for (const [key, value] of Object.entries(raw)) {
        if ((key === "content" || key === "data") && typeof value === "string" && value.length > 500) {
            stripped.push(`${key}:${Math.round(value.length / 1024)}KB`);
            continue;
        }
        kept[key] = value;
    }

    const envelope: Record<string, unknown> = { tool: name, input: kept };
    if (stripped.length > 0) {
        envelope.stripped = stripped;
    }
    if (exit) {
        envelope.exit = exit;
    }
    if (hasImage) {
        envelope.hasImage = true;
    }
    if (name === "question" && texts.length > 0) {
        envelope.answer = cap(texts.join(" ").replace(/^User has answered your questions:\s*/, ""), 500);
    }
    if (name === "edit") {
        const oldText = typeof kept.oldString === "string" ? kept.oldString : "";
        const newText = typeof kept.newString === "string" ? kept.newString : "";
        if (oldText.length + newText.length > 16384) {
            envelope.truncated = true;
            envelope.addedLines = newText.split("\n").length;
            envelope.removedLines = oldText.split("\n").length;
            delete kept.oldString;
            delete kept.newString;
        }
    }
    for (const [key, value] of Object.entries(kept)) {
        if (typeof value === "string" && value.length > TEXT_CAP) {
            kept[key] = cap(value);
        }
    }
    return JSON.stringify(envelope);
}

// 최신 원본 행부터 훑어 화면 행을 최대 DISPLAY_LIMIT개 만든다.
// assistant 본문은 두 형식이다: 예전 것은 message.data.content[], 최근 것은 session_part.
export function buildThreadRows(
    rows: RawMessageInput[],
    parts: RawPartInput[],
): { messages: ThreadRow[]; truncated: boolean } {
    const partBlocks = new Map<string, ToolBlock[]>();
    for (const part of parts) {
        const block = parseJson<ToolBlock>(part.data);
        if (!block) {
            continue;
        }
        const list = partBlocks.get(part.messageId) ?? [];
        list.push(block);
        partBlocks.set(part.messageId, list);
    }

    const out: { id: string; role: string; kind: string; body: string; createdAt: string | null }[] = [];
    let truncated = rows.length >= RAW_LIMIT;

    for (const row of rows) {
        if (out.length >= DISPLAY_LIMIT) {
            truncated = true;
            break;
        }
        const json = parseJson<MessageJson>(row.data);
        const createdAt = new Date(row.timeCreated).toISOString();
        let stop = false;
        const push = (suffix: string, role: string, kind: string, body: string) => {
            if (body.length === 0) {
                return false;
            }
            out.push({
                id: suffix.length > 0 ? `${row.id}#${suffix}` : row.id,
                role,
                kind,
                body,
                createdAt,
            });
            if (out.length >= DISPLAY_LIMIT) {
                truncated = true;
                return true;
            }
            return false;
        };

        if (row.type === "user") {
            const text = textOf(json?.metadata?.displayText) || textOf(json?.text);
            if (push("", "user", "text", cap(text))) {
                break;
            }
            continue;
        }
        if (row.type === "assistant") {
            const inline = Array.isArray(json?.content) ? json.content : [];
            const blocks = inline.length > 0 ? inline : (partBlocks.get(row.id) ?? []);
            let part = 0;
            for (const block of blocks) {
                if (block.type === "text") {
                    const body = textOf(block.text);
                    if (body.length > 0) {
                        stop = push(String(part), "assistant", "text", cap(body));
                        part += 1;
                    }
                } else if (block.type === "tool") {
                    const envelope = toolEnvelope(block);
                    if (envelope) {
                        stop = push(String(part), "assistant", "tool", envelope);
                        part += 1;
                    }
                }
                if (stop) {
                    break;
                }
            }
            if (stop) {
                break;
            }
            continue;
        }
        if (row.type === "compaction") {
            const summary = textOf(json?.summary);
            if (summary.length > 0 && push("", "system", "compaction", cap(summary))) {
                break;
            }
        }
        // idle/system/synthetic/model-switched/location-switched는 화면에 내보내지 않는다.
    }

    const messages: ThreadRow[] = out
        .slice()
        .reverse()
        .map((row, index) => ({ ...row, seq: index }));
    return { messages, truncated };
}
