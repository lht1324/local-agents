// TTY 선택 UI. 레거시 push/pull과 분리해 남긴 공용 함수.
// 의존성 없이 방향키/스페이스/엔터만 쓴다.

// TTY 체크박스. 방향키 이동, 스페이스 토글, 엔터 확정, a 전체.
export async function checkboxPick(labels: string[], initial: boolean[]): Promise<number[]> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        return initial.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
    }
    const checked = [...initial];
    let cursor = Math.max(0, initial.findIndex((v) => v));
    const render = () => {
        let out = "";
        labels.forEach((label, i) => {
            out += `${i === cursor ? ">" : " "} [${checked[i] ? "x" : " "}] ${label}\n`;
        });
        return out;
    };
    process.stdout.write(render());
    const lines = labels.length;
    return new Promise((resolve) => {
        const stdin = process.stdin;
        const cleanup = () => {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.removeListener("data", onData);
        };
        const redraw = () => {
            process.stdout.write(`\x1B[${lines}A\x1B[J${render()}`);
        };
        const onData = (key: Buffer) => {
            const s = key.toString();
            if (s === "\u0003") {
                cleanup();
                resolve([]);
            } else if (s === "\r" || s === "\n") {
                cleanup();
                resolve(checked.map((v, i) => (v ? i : -1)).filter((i) => i >= 0));
            } else if (s === " ") {
                checked[cursor] = !checked[cursor];
                redraw();
            } else if (s.toLowerCase() === "a") {
                const all = !checked.every((v) => v);
                for (let i = 0; i < checked.length; i++) {
                    checked[i] = all;
                }
                redraw();
            } else if (s.toLowerCase() === "n") {
                for (let i = 0; i < checked.length; i++) {
                    checked[i] = false;
                }
                redraw();
            } else if (s === "\u001b") {
                // Esc 단독. 방향키는 뒤에 바이트가 따라온다.
                setTimeout(() => {
                    cleanup();
                    resolve([]);
                }, 60);
            } else if (s === "\u001b[A") {
                cursor = (cursor - 1 + labels.length) % labels.length;
                redraw();
            } else if (s === "\u001b[B") {
                cursor = (cursor + 1) % labels.length;
                redraw();
            }
        };
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
    });
}

// TTY 단일 선택. 없으면(파이프·플래그) 묻지 않는다.
export async function radioPick(labels: string[], initial = 0): Promise<number | null> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        return initial >= 0 && initial < labels.length ? initial : null;
    }
    let cursor = Math.max(0, Math.min(initial, labels.length - 1));
    const render = () => {
        let out = "";
        labels.forEach((label, i) => {
            out += `${i === cursor ? ">" : " "} (${i === cursor ? "•" : " "}) ${label}\n`;
        });
        return out;
    };
    process.stdout.write(render());
    const lines = labels.length;
    return new Promise((resolve) => {
        const stdin = process.stdin;
        let settled = false;
        const cleanup = () => {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.removeListener("data", onData);
        };
        const finish = (value: number | null) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve(value);
        };
        const redraw = () => {
            process.stdout.write(`\x1B[${lines}A\x1B[J${render()}`);
        };
        const onData = (key: Buffer) => {
            const s = key.toString();
            if (s === "\u0003") {
                finish(null);
            } else if (s === "\r" || s === "\n") {
                finish(cursor);
            } else if (s === "\u001b") {
                // Esc 단독. 방향키는 뒤에 바이트가 따라온다.
                setTimeout(() => finish(null), 60);
            } else if (s === "\u001b[A") {
                cursor = (cursor - 1 + labels.length) % labels.length;
                redraw();
            } else if (s === "\u001b[B") {
                cursor = (cursor + 1) % labels.length;
                redraw();
            }
        };
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
    });
}
