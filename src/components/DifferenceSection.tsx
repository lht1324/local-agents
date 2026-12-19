const REMOTE_POINTS = [
    "Good for controlling a remote machine",
    "Sessions stay on that host",
    "Needs the host online and reachable",
    "Web view is similar in spirit",
] as const;

const LOCAL_POINTS = [
    "Each PC runs OpenCode locally",
    "Share once, link once",
    "Full history and context travel with the session",
    "Optional web check-in included",
] as const;

export default function DifferenceSection() {
    return (
        <section className="border-t border-line">
            <div className="mx-auto w-full max-w-6xl px-4 py-16">
                <p className="font-mono text-xs text-go">$ why localagents</p>
                <h2 className="mt-2 max-w-[55ch] text-2xl font-bold tracking-tight">
                    OpenCode sessions live on one PC. LocalAgents makes them follow you.
                </h2>
                <p className="mt-2 max-w-[70ch] text-sm text-dim">
                    SSH and remote access connect you to a running machine. LocalAgents syncs the session itself, so the
                    same conversation continues in OpenCode on another PC.
                </p>

                <div className="mt-8 grid gap-6 md:grid-cols-2">
                    <div className="rounded border border-line bg-ink p-6">
                        <p className="font-mono text-xs text-dim">SSH / remote / pairing</p>
                        <h3 className="mt-2 text-lg font-bold">Connect to one machine</h3>
                        <p className="mt-1 text-sm text-dim">A window into a single running OpenCode host.</p>
                        <ul className="mt-4 space-y-2">
                            {REMOTE_POINTS.map((point) => (
                                <li key={point} className="flex gap-2 text-sm text-fog">
                                    <span className="font-mono text-dim">&gt;</span>
                                    {point}
                                </li>
                            ))}
                        </ul>
                    </div>

                    <div className="rounded border border-line bg-panel p-6">
                        <p className="font-mono text-xs text-go">LocalAgents</p>
                        <h3 className="mt-2 text-lg font-bold">Sync the session itself</h3>
                        <p className="mt-1 text-sm text-dim">Each PC keeps a real local OpenCode session.</p>
                        <ul className="mt-4 space-y-2">
                            {LOCAL_POINTS.map((point) => (
                                <li key={point} className="flex gap-2 text-sm text-fog">
                                    <span className="font-mono text-go">&gt;</span>
                                    {point}
                                </li>
                            ))}
                        </ul>
                    </div>
                </div>

                <p className="mt-6 max-w-[70ch] text-sm text-dim">
                    Web check-in is a bonus. The core is a session that lives on each PC, not a window into one machine.
                </p>
            </div>
        </section>
    );
}
