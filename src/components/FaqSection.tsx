const FAQ_ITEMS = [
    {
        question: "How is this different from SSH or OpenCode's pairing?",
        answer: [
            "LocalAgents is built for a different job. It shares local sessions across your PCs. SSH and OpenCode's pairing are mostly about connecting to one PC that is already running OpenCode and controlling that machine. LocalAgents syncs the session history and context between PCs, so you can continue the same conversation in OpenCode on another PC.",
            "It also includes remote-style access. When a PC is on, you can check in on its sessions from the web, send instructions, and approve requests.",
        ],
    },
    {
        question: "Are my files or Git repository uploaded?",
        answer: [
            "No. LocalAgents syncs only the session history and context, not your project files or Git repository. When you link a session on another PC, you choose which local folder it should use. If the project is not on that PC yet, `localagents link` guides you to clone it first and link again.",
        ],
    },
    {
        question: "Do both PCs need to be online at the same time?",
        answer: [
            "No. Each PC syncs through the cloud independently. You can share from one PC and link later when the other PC is online. Once linked, each PC keeps its own local copy, so you can keep working even if the other PC is off.",
            "Synced sessions stay readable from the web when a PC is off. Sending instructions or approving tool requests from the web is available only while the target PC is online.",
        ],
    },
    {
        question: "Can I use the same session on two PCs at the same time?",
        answer: [
            "LocalAgents is meant to be used from one PC at a time. There is no locking or merge step for two active writers. Messages from both PCs may still sync, but the conversation can become interleaved or out of order, so simultaneous work is not supported. Pause on one PC, let it finish syncing, then continue on the other.",
        ],
    },
    {
        question: "Is LocalAgents for autonomous agentic coding?",
        answer: [
            "Not primarily. LocalAgents is for people who work through sessions one at a time, using OpenCode as an advisor or pair programmer with you in the loop. It is not designed for unattended, always-on agent loops. I built it for that exact workflow and use it that way.",
            "If you really want to try unattended loops anyway, I won't stop you. I can't guarantee how it will turn out, though. If it works, let me know.",
        ],
    },
    {
        question: "Is my data encrypted?",
        answer: [
            "Traffic is encrypted in transit with HTTPS. Session message content is encrypted at rest with AES-256-GCM, so direct database queries see ciphertext only. It is not end-to-end encrypted. LocalAgents decrypts session content on the server to sync and display it, and some session metadata is stored separately. We recommend full-disk encryption on your PCs.",
        ],
    },
    {
        question: "Which operating systems are supported?",
        answer: [
            "macOS and Linux are supported today. Windows is not officially supported yet. Linux varies by distribution. I can't guarantee it will work on every distro.",
        ],
    },
    {
        question: "What happens after the 30-day free trial?",
        answer: [
            "Nothing is charged automatically, and no card is required to start. When the trial ends, syncing pauses and the web inbox is locked. Your local sessions stay on your PCs. Subscribe to continue syncing and viewing them on the web.",
        ],
    },
    {
        question: "Why is a session missing from the web inbox?",
        answer: [
            "Only shared sessions appear in the web inbox. If a session is still only on one of your PCs, run `localagents share` on that PC, then refresh this page.",
        ],
    },
] as const;

function RichText({ text }: { text: string }) {
    const parts = text.split(/(`[^`]+`)/g).filter((part) => part.length > 0);
    return (
        <>
            {parts.map((part, index) => {
                if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
                    return (
                        <code key={index} className="font-mono text-xs text-fog">
                            {part.slice(1, -1)}
                        </code>
                    );
                }
                return <span key={index}>{part}</span>;
            })}
        </>
    );
}

export default function FaqSection() {
    return (
        <section id="faq" className="scroll-mt-14 border-t border-line">
            <div className="mx-auto w-full max-w-6xl px-4 py-16">
                <p className="font-mono text-xs text-go">$ faq</p>
                <h2 className="mt-2 text-2xl font-bold tracking-tight">Common questions</h2>
                <div className="mt-6 border-t border-line">
                    {FAQ_ITEMS.map((item, index) => (
                        <details key={item.question} open={index === 0} className="border-b border-line py-4">
                            <summary className="cursor-pointer font-mono text-sm font-bold text-fog">
                                {item.question}
                            </summary>
                            <div className="mt-2 space-y-2">
                                {item.answer.map((paragraph) => (
                                    <p key={paragraph} className="max-w-[75ch] text-sm text-dim">
                                        <RichText text={paragraph} />
                                    </p>
                                ))}
                            </div>
                        </details>
                    ))}
                </div>
            </div>
        </section>
    );
}
