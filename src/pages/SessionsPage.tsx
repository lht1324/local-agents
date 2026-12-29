import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Lock } from "lucide-react";
import { Link } from "react-router";
import SessionsEmptyState from "@/components/SessionsEmptyState";
import { sessionsClientAPI, type SessionRow } from "@/lib/api/client/sessionsClientAPI";

// 절대 시각은 모든 행이 같아 의미가 없다. 마지막으로 본문이 올라온 시점을 상대 표기로 보여준다.
function relativeTime(iso: string | null): string | null {
    if (!iso) {
        return null;
    }
    const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (minutes < 1) {
        return "just now";
    }
    if (minutes < 60) {
        return `${minutes} min ago`;
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
        return `${hours}h ago`;
    }
    return `${Math.floor(hours / 24)}d ago`;
}

export default function SessionsPage() {
    const [lockedOpen, setLockedOpen] = useState(false);
    const { data, isLoading, error } = useQuery({
        queryKey: ["sessions"],
        queryFn: sessionsClientAPI.getSessions,
    });

    const items: SessionRow[] = data?.items ?? [];

    return (
        <main className="mx-auto max-w-5xl px-6 py-10">
            <h1 className="font-mono text-xl font-bold">Sessions</h1>
            <p className="mt-2 text-sm text-dim">Sessions from your connected PCs. Share one to sync its full history.</p>

            {isLoading && <p className="mt-4 font-mono text-xs text-dim">loading…</p>}
            {error && <p className="mt-4 font-mono text-xs text-stop">{error.message}</p>}

            {!isLoading && !error && items.length === 0 && (
                <div className="mt-4">
                    <SessionsEmptyState />
                </div>
            )}

            {items.length > 0 && (
                <ul className="mt-4 space-y-2">
                    {items.map((row) => {
                        const synced = relativeTime(row.lastBodySyncAt);
                        if (row.encryptionMode === "private") {
                            return (
                                <li key={row.id} className="rounded border border-line bg-panel p-4">
                                    <button
                                        type="button"
                                        onClick={() => setLockedOpen(true)}
                                        className="block w-full text-left"
                                    >
                                        <span className="flex items-center gap-2 font-bold">
                                            <Lock className="size-4 text-dim" aria-hidden="true" />
                                            Private session
                                        </span>
                                        <p className="mt-1 flex flex-wrap items-center gap-2 font-mono text-xs">
                                            <span className="text-dim">locked</span>
                                            <span className="text-dim">
                                                {synced ? `synced ${synced}` : "no messages yet"}
                                            </span>
                                        </p>
                                    </button>
                                </li>
                            );
                        }
                        return (
                            <li key={row.id} className="rounded border border-line bg-panel p-4">
                                <Link to={`/sessions/${row.id}`} className="block">
                                    <span className="font-bold hover:underline">{row.title || row.id}</span>
                                    <p className="mt-1 flex flex-wrap items-center gap-2 font-mono text-xs">
                                        {row.live ? (
                                            <span className="text-go">● live</span>
                                        ) : (
                                            <span className="text-dim">shared</span>
                                        )}
                                        <span className={row.status === "active" ? "text-go" : "text-dim"}>
                                            {row.status}
                                        </span>
                                        {row.hostLabel ? <span className="text-dim">{row.hostLabel}</span> : null}
                                        {row.linkedDeviceCount > 0 ? (
                                            <span className="text-dim">
                                                {row.linkedDeviceCount} {row.linkedDeviceCount === 1 ? "PC" : "PCs"} linked
                                            </span>
                                        ) : null}
                                        <span className="text-dim">{synced ? `synced ${synced}` : "no messages yet"}</span>
                                    </p>
                                </Link>
                            </li>
                        );
                    })}
                </ul>
            )}

            {!isLoading && !error && items.length > 0 && (
                <div className="mt-6 rounded border border-line bg-panel px-4 py-3">
                    <p className="text-sm text-dim">
                        Do not see a session from one of your PCs? Run{" "}
                        <span className="font-mono text-xs text-fog">localagents share</span> on that PC, then refresh
                        this page.
                    </p>
                </div>
            )}

            {lockedOpen && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="private-session-lock-title"
                >
                    <div className="w-full max-w-sm rounded border border-line bg-panel p-5">
                        <h2 id="private-session-lock-title" className="flex items-center gap-2 font-mono text-base font-bold">
                            <Lock className="size-4 text-dim" aria-hidden="true" />
                            Private session
                        </h2>
                        <p className="mt-2 text-sm text-dim">
                            Private sessions can't be viewed in the web inbox. Open this session on one of your linked
                            PCs — for example over SSH.
                        </p>
                        <button
                            type="button"
                            onClick={() => setLockedOpen(false)}
                            className="mt-4 rounded border border-line px-3 py-1.5 font-mono text-xs text-fog hover:border-fog"
                        >
                            Close
                        </button>
                    </div>
                </div>
            )}
        </main>
    );
}
