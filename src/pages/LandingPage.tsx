import { useEffect } from "react";
import { Link } from "react-router";
import FeaturesSection from "@/components/FeaturesSection";
import DifferenceSection from "@/components/DifferenceSection";
import PricingSection from "@/components/PricingSection";
import { setPageMeta } from "@/lib/meta";

const SETUP_STEPS = [
    {
        code: "$ npx localagents@latest login",
        title: "Connect your PCs",
        body: "Run once on each PC. Approve in the browser; syncing keeps running in the background.",
    },
    {
        code: "$ localagents share",
        title: "Share a session",
        body: "Run on the PC that has the session. Full history and context upload once.",
    },
    {
        code: "$ localagents link",
        title: "Link it on another PC",
        body: "Pick the session and a project folder. Both PCs stay in sync from then on.",
    },
] as const;

const PHONE_STEPS = [
    {
        code: "https://localagents.link/sessions",
        title: "Check in from the web",
        body: "Watch the thread, send instructions, and approve tool requests from your phone.",
    },
] as const;

const TRANSCRIPT = [
    { text: "$ localagents share", tone: "prompt" },
    { text: "  sharing ses_f7c0d15f [####################] 420/420", tone: "out" },
    { text: "shared ses_f7c0d15f — uploaded 420 messages.", tone: "out" },
    { text: "this device is linked. on another PC: localagents link", tone: "out" },
    { text: "", tone: "out" },
    { text: "$ localagents link", tone: "prompt" },
    { text: "1 shared session: TailoredAd", tone: "out" },
    { text: "  folder: /Users/you/projects/tailored-ad", tone: "out" },
    { text: "  linking ses_f7c0d15f [####################] 420/420", tone: "out" },
    { text: "Linked 1 session:", tone: "out" },
    { text: "  TailoredAd → /Users/you/projects/tailored-ad (applied 420)", tone: "out" },
    { text: "open the session in OpenCode. if it is not listed, reopen the app.", tone: "out" },
    { text: "", tone: "out" },
    { text: "# optional, from the web:", tone: "dim" },
    { text: "#   bash  npm run build        [Allow]  [Deny]", tone: "dim" },
] as const;

type Step = {
    code: string;
    title: string;
    body: string;
};

function StepList({ steps }: { steps: readonly Step[] }) {
    return (
        <ol className="mt-4">
            {steps.map((step, i) => {
                const isCommand = step.code.startsWith("$ ");
                const protocolAt = isCommand ? -1 : step.code.indexOf("://");
                const protocol = protocolAt >= 0 ? step.code.slice(0, protocolAt + 3) : null;
                const code = isCommand ? step.code.slice(2) : protocol ? step.code.slice(protocol.length) : step.code;
                return (
                    <li key={step.title} className="border-t border-line py-6">
                        <div className="flex items-start gap-4">
                            <span className="pt-1.5 font-mono text-sm text-go">{String(i + 1).padStart(2, "0")}</span>
                            <div className="min-w-0 flex-1">
                                <div className="inline-flex items-center rounded border border-line bg-black px-3 py-1.5">
                                    <span className="font-mono text-xs">
                                        {isCommand ? <span className="text-go">$ </span> : null}
                                        {protocol ? <span className="text-dim">{protocol}</span> : null}
                                        <span className="text-fog">{code}</span>
                                    </span>
                                </div>
                                <h4 className="mt-3 font-bold">{step.title}</h4>
                                <p className="mt-1 max-w-[60ch] text-sm text-dim">{step.body}</p>
                            </div>
                        </div>
                    </li>
                );
            })}
        </ol>
    );
}

export default function LandingPage() {
    useEffect(() => {
        setPageMeta({ path: "/" });
    }, []);

    return (
        <main>
            <section className="mx-auto w-full max-w-6xl px-4 py-16 md:py-20">
                <div className="grid items-center gap-10 md:grid-cols-2">
                    <div>
                        <p className="font-mono text-sm text-go">$ localagents share</p>
                        <h1 className="mt-4 text-4xl font-bold tracking-tight md:text-5xl">
                            Share an OpenCode session between your PCs.
                        </h1>
                        <p className="mt-4 max-w-[65ch] text-dim">
                            Full history and context travel with the session. Link it once and both PCs stay in sync.
                            Check in from the web when you are away.
                        </p>
                        <div className="mt-6 flex gap-3">
                            <Link to="/auth/sign-in" className="rounded bg-go px-4 py-2 font-mono text-sm font-bold text-ink">
                                Start free
                            </Link>
                            <a href="#how" className="rounded border border-line px-4 py-2 font-mono text-sm text-fog">
                                See how it works
                            </a>
                        </div>
                        <p className="mt-3 font-mono text-xs text-dim">30 days free · No card required · No auto-billing</p>
                        <p className="mt-2 font-mono text-xs text-dim">
                            <span className="text-go">$ </span>npx localagents@latest login
                        </p>
                        <div className="mt-10 flex items-center gap-3" aria-label="Supported agents">
                            <p className="text-sm text-dim">Works with</p>
                            <span className="flex h-7 w-7 items-center justify-center rounded border border-line bg-black">
                                <img
                                    src="https://cdn.simpleicons.org/opencode/9ca3af"
                                    alt="OpenCode"
                                    width={16}
                                    height={16}
                                    className="h-4 w-4"
                                />
                            </span>
                        </div>
                    </div>
                    <div className="rounded border border-line bg-ink p-4">
                        <pre className="overflow-x-auto font-mono text-xs leading-relaxed">
                            {TRANSCRIPT.map((line, i) => (
                                <span
                                    key={i}
                                    className={
                                        line.tone === "prompt"
                                            ? "block text-go"
                                            : line.tone === "dim"
                                              ? "block text-dim"
                                              : "block text-fog"
                                    }
                                >
                                    {line.text || "\u00A0"}
                                </span>
                            ))}
                        </pre>
                    </div>
                </div>
            </section>

            <FeaturesSection />

            <DifferenceSection />

            <section id="how" className="scroll-mt-14 border-t border-line">
                <div className="mx-auto w-full max-w-6xl px-4 py-16">
                    <h2 className="text-2xl font-bold tracking-tight">How it works</h2>
                    <p className="mt-2 max-w-[65ch] text-sm text-dim">
                        One daemon per PC. No SSH, no copying transcripts between machines.
                    </p>
                    <StepList steps={SETUP_STEPS} />
                    <div className="border-t border-line pt-6">
                        <h3 className="text-lg font-bold">Your phone is optional</h3>
                        <p className="mt-1 text-sm text-dim">Same sessions, when you are away from the desk.</p>
                        <StepList steps={PHONE_STEPS} />
                    </div>
                </div>
            </section>

            <PricingSection />

            <section className="border-t border-line">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-16 md:flex-row md:items-center md:justify-between">
                    <div>
                        <h2 className="text-3xl font-bold tracking-tight">Start on your desktop. Finish anywhere.</h2>
                        <p className="mt-2 text-dim">One daemon per PC. One inbox for approvals.</p>
                    </div>
                    <Link
                        to="/auth/sign-in"
                        className="inline-block shrink-0 rounded bg-go px-5 py-2.5 font-mono text-sm font-bold text-ink"
                    >
                        Start free
                    </Link>
                </div>
            </section>

            <section className="border-t border-line" aria-label="Footer">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-4 py-5 md:flex-row md:items-center md:justify-between">
                    <p className="font-mono text-xs text-dim">
                        $ share · link · sync · approve
                    </p>
                    <nav className="flex gap-4">
                        <Link to="/legal/terms" className="font-mono text-xs text-dim transition-colors hover:text-fog">
                            Terms
                        </Link>
                        <Link to="/legal/privacy" className="font-mono text-xs text-dim transition-colors hover:text-fog">
                            Privacy
                        </Link>
                        <Link to="/legal/refunds" className="font-mono text-xs text-dim transition-colors hover:text-fog">
                            Refunds
                        </Link>
                    </nav>
                </div>
            </section>
        </main>
    );
}
