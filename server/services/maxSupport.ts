/**
 * Max's answers to support requests: refunds, payments, sign-in, copyright,
 * privacy, security, bugs, and "I need a person".
 *
 * These are checked before the general knowledge base, because matching single
 * words is not good enough here ("someone stole my song" is not a question
 * about songwriting). The policies must match the Terms page.
 */
export type SupportCategory = "general" | "billing" | "technical" | "account";

/** What the chat offers next: a message to the team, or a page of the app. */
export type SupportHandoff =
  | { type: "team"; label: string; subject: string; category: SupportCategory; priority: "medium" | "high" | "critical" }
  | { type: "page"; label: string; href: string };

export interface SupportAnswer { topic: string; content: string; handoffs: SupportHandoff[] }

const team = (subject: string, category: SupportCategory, priority: "medium" | "high" | "critical" = "medium", label = "Send this to the team"): SupportHandoff =>
  ({ type: "team", label, subject, category, priority });
const page = (label: string, href: string): SupportHandoff => ({ type: "page", label, href });

/** The first match wins, so the more serious and more specific topics come first. */
const TOPICS: { topic: string; ask: RegExp; content: string; handoffs: SupportHandoff[] }[] = [
  {
    topic: "hacked",
    ask: /\bhacked\b|\bhijacked\b|(?:someone|somebody).{0,20}(?:in|into|using|accessed|access to) my account|not me.{0,20}(?:logged|signed) in|unauthori[sz]ed (?:login|access|sign)/,
    content: `Let's lock your account down right away:

1. **Change your password**: use "Forgot password" on the login page, or Settings → Security if you're signed in.
2. **Log out every other device**: Settings → Security → login history → "Log out all other devices".
3. **Turn on two-factor sign-in**: Settings → Security.

Then tell the team, so a person can check your account. Say what looked wrong and when.`,
    handoffs: [team("My account may have been accessed by someone else", "account", "critical", "Alert the team now")],
  },
  {
    topic: "security-report",
    ask: /vulnerabilit|security (?:hole|issue|bug|flaw|report|problem|researcher)|\bexploit\b|\bxss\b|sql injection|responsible disclosure|data (?:leak|breach)/,
    content: `Thank you for telling us. Please send the team what you found, the steps to see it, and what it could affect. Don't include other people's personal data, and please give us time to fix it before sharing it publicly.`,
    handoffs: [team("Security report", "technical", "critical", "Send a security report")],
  },
  {
    topic: "copyright",
    ask: /\bdmca\b|take ?-?down|copyright (?:claim|strike|infring|notice|violation|complaint|owner|question|issue)|infring|(?:stole|stolen|stealing|copied|using|uploaded|ripped).{0,40}\b(?:my|our)\b.{0,25}(?:song|songs|music|beat|beats|track|tracks|art|artwork|cover|video)|(?:my|our) (?:song|music|beat|track|artwork|video).{0,20}(?:stolen|copied|without (?:my )?permission)/,
    content: `If something on Max Booster uses your work without permission, file a copyright notice. The form on our copyright page records it and gives you a notice number. You'll need a link to your original work, a link to the copy, and your contact details.

Did someone file a notice against **your** music? You can reply with a counter-notice. Send the team your notice number and they'll help.`,
    handoffs: [page("File a copyright notice", "/dmca"), team("Copyright question", "general", "high")],
  },
  {
    topic: "refund",
    ask: /refund|money ?back|charge ?back|(?:charged|billed) (?:me )?(?:twice|again|too much|wrong|by mistake|after)|double.?charg|overcharg|wrong amount/,
    content: `Every plan has a **90-day money-back guarantee**: a full refund within 90 days of your first purchase.

To ask for one, send the team a message with your purchase date, and the reason if you'd like to share it. After 90 days you can still cancel in **Settings → Billing** to stop future charges, and you keep access until the end of the period you've paid for.`,
    handoffs: [team("Refund request", "billing", "high", "Ask for a refund")],
  },
  {
    topic: "payment-problem",
    ask: /(?:payment|card|charge|checkout|billing|subscription).{0,30}(?:fail|declin|reject|refus|error|not work|isn.?t work|won.?t|doesn.?t work|problem|issue)|(?:fail|declin|reject)\w*.{0,20}(?:payment|card|checkout)|can.?t (?:pay|check ?out|subscribe)/,
    content: `When a payment doesn't go through:

1. Go to **Settings → Billing** and check your card, or add another one.
2. Try the payment again there.
3. Still declined? Your bank usually has to approve it, so a quick call to them often fixes it.

If you were charged but your plan isn't active, send the team a message with the date and amount. Never send your card number.`,
    handoffs: [page("Open Settings", "/settings"), team("Payment problem", "billing", "high")],
  },
  {
    topic: "lost-two-factor",
    ask: /(?:lost|new|broke|broken|stolen|changed).{0,25}(?:phone|device|authenticator)|(?:two.?factor|2fa|authenticator|verification code).{0,40}(?:lost|can.?t|cannot|without|not work|no longer|don.?t have)|(?:can.?t|cannot|lost).{0,30}(?:two.?factor|2fa|authenticator)/,
    content: `If you can't use your authenticator app, a person has to help, because we must be sure it's really you. Send the team a message from the email address on your account and say what happened to your device. Never send your password or a code.

Still signed in on another device? Open **Settings → Security** there and create new recovery codes first.`,
    handoffs: [team("Locked out: lost two-factor device", "account", "high")],
  },
  {
    topic: "sign-in",
    ask: /(?:can.?t|cannot|can not|unable to|won.?t let me|trouble|problem|issue).{0,20}(?:log|logging|sign|signing).?in|(?:can.?t|cannot) (?:access|get into) (?:my )?account|forg[eo]t\w*.{0,12}password|reset.{0,12}password|password reset|locked out|account (?:is )?locked/,
    content: `Let's get you back in:

1. Open the login page and choose **Forgot password**.
2. Enter the email address on your account. If a reset message doesn't arrive in a few minutes, check your spam folder.
3. After several wrong tries, sign-in is paused for a short time. Wait 15 minutes and try again.

Still stuck? Send the team a message with the email address on your account. Never send your password.`,
    handoffs: [page("Reset my password", "/forgot-password"), team("I can't sign in", "account", "high")],
  },
  {
    topic: "release-problem",
    ask: /(?:release|song|single|album|track|distribution).{0,30}(?:reject|denied|refused|failed|stuck|not (?:live|showing|on|up)|isn.?t (?:live|showing|on|up)|missing|taken down)|why (?:was|is|did).{0,20}(?:release|song|single|album|track)/,
    content: `Open **Distribution** and look at the release's status. It shows where it stands and, if it was turned down, the reason.

• **Turned down:** fix what the reason names (often artwork, titles, credits or a sample that isn't cleared) and submit it again.
• **Waiting for approval:** if you work in a shared workspace, an approver has to accept it under **Workspaces → Approvals** before it can be sent.
• **Sent but not visible yet:** stores take different amounts of time to publish.

If the status doesn't explain it, send the team the release title.`,
    handoffs: [page("Open Distribution", "/distribution"), team("Problem with a release", "technical", "high")],
  },
  {
    topic: "approvals",
    ask: /(?:approv\w*|sign.?off).{0,40}(?:release|workspace|team|payout|request)|(?:workspace|team|release).{0,30}approv/,
    content: `Approvals live in **Workspaces**: open your workspace and choose **Approvals**.

When someone sends a release for approval, it can't go to the stores until an approver accepts it. Approvers can accept or turn down each request there, and the person who asked sees the result.`,
    handoffs: [page("Open Workspaces", "/workspaces")],
  },
  {
    topic: "statement-import",
    ask: /(?:import|upload|add).{0,25}statement|statement.{0,20}(?:import|upload|csv)|csv.{0,20}royalt|royalt\w*.{0,20}csv/,
    content: `To add a royalty statement from a distributor or publisher, open **Royalties → Statements** and use the import box. Choose the file, check the preview, then confirm. Lines that can't be matched are listed, so you can correct them instead of losing them.`,
    handoffs: [page("Open Royalties", "/royalties"), team("Help with a royalty statement", "billing")],
  },
  {
    topic: "pre-save",
    ask: /pre.?save|hyper.?follow|smart ?link/,
    content: `Pre-save pages are called **HyperFollow** pages here. Open **Distribution**, go to the HyperFollow tab and create one: add your cover, a short text and your music links. You get a public link to share.

Fans can open your music links and leave their email address to hear when it's out. The same tab shows visits, link clicks and the fan emails you've collected. When you distribute a release, you can also have the page created for you.`,
    handoffs: [page("Open Distribution", "/distribution")],
  },
  {
    topic: "verification",
    ask: /verif\w+.{0,25}(?:identity|id\b|document|kyc|account)|(?:identity|id|kyc).{0,10}(?:verif|check)|\bkyc\b/,
    content: `Identity checks are on the **Verification** page. It lists the documents needed for your level, lets you upload them, and shows whether they're being reviewed, accepted or need to be sent again.`,
    handoffs: [page("Open Verification", "/verification"), team("Question about my identity check", "account")],
  },
  {
    topic: "privacy",
    ask: /privacy (?:request|question|complaint|concern|officer)|data protection|\bccpa\b|who has my data|(?:access|delete|erase|correct|copy).{0,20}(?:my|personal) (?:data|information)/,
    content: `You control your data in **Settings → Privacy**:

• **Get a copy:** use the data export there.
• **Delete your account and data:** choose "Delete Account" on the same page. Download anything you want to keep first.
• **Correct something:** edit it in **Settings → Profile**.

For anything else about your personal data, or if you don't have an account, send the team a message.`,
    handoffs: [page("Open Settings", "/settings"), team("Privacy request", "account", "high")],
  },
  {
    topic: "legal",
    ask: /\blegal\b|lawyer|attorney|lawsuit|subpoena|\bsue\b|terms of (?:service|use)|formal (?:claim|complaint)|dispute (?:with|resolution)/,
    content: `Our rules are on the **Terms** and **Privacy** pages. I can point you to the right part, but I can't give legal advice.

For a legal question or a formal complaint, send the team a message with your name, how to reach you, and what it's about.`,
    handoffs: [page("Read the Terms", "/terms"), team("Legal question", "general", "high")],
  },
  {
    topic: "bug",
    ask: /(?:report|found|find|submit).{0,12}(?:bug|problem|error|issue|glitch)|\bbug report\b/,
    content: `Thanks for catching it. Tell the team:

• what you were doing, and on which page
• what you expected, and what happened instead
• your device and browser, and the exact error message if there was one`,
    handoffs: [team("Problem report", "technical", "medium", "Report the problem")],
  },
  {
    topic: "person",
    ask: /\bhuman\b|real person|\b(?:a|the) (?:person|agent|representative)\b|customer (?:service|support|care)|(?:contact|reach|message|email|write to|talk to|speak to|speak with|call) (?:you|us|support|the team|someone|somebody|staff)|support ticket|open a ticket|(?:need|want|get) support/,
    content: `Of course. Write your message and I'll pass it to the team. It goes straight to the people who run Max Booster, and I'll show you how the reply reaches you.

You can also ask me first. I can often sort it out right away.`,
    handoffs: [team("Message for the team", "general", "medium", "Write to the team")],
  },
];

export function supportAnswer(message: string): SupportAnswer | null {
  const text = message.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  // "Payout" questions are about money going out, which the royalties answers cover.
  const found = TOPICS.find((item) => item.ask.test(text) && !(item.topic === "payment-problem" && /payout/.test(text)));
  return found ? { topic: found.topic, content: found.content, handoffs: found.handoffs } : null;
}

/** Offered under any answer when Max isn't sure or the person sounds stuck. */
export const TALK_TO_TEAM = team("Question for the team", "general", "medium", "Ask the team instead");
