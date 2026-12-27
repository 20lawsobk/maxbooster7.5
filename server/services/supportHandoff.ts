import { z } from "zod";

/** A message Max passes to the team. Only signed-out visitors need to give an email. */
export const teamMessageSchema = z.object({
  message: z.string().trim().min(1).max(5000),
  subject: z.string().trim().min(1).max(200).default("Message for the team"),
  category: z.enum(["general", "billing", "technical", "account"]).default("general"),
  priority: z.enum(["medium", "high", "critical"]).default("medium"),
  email: z.string().trim().email().max(254).optional(),
});
export type TeamMessage = z.infer<typeof teamMessageSchema>;

type Sender = { id: string; email?: string | null } | null;
export type TeamResult =
  | { ok: true; ticketId: string | null; message: string }
  | { ok: false; status: 400 | 503; error: string };

export interface TeamChannels {
  createTicket(userId: string, ticket: { subject: string; description: string; category: string; priority: string; status: string }): Promise<{ id: string }>;
  tellOwner(from: string, subject: string, message: string, ticketId: string | null): Promise<boolean>;
}

const live: TeamChannels = {
  async createTicket(userId, ticket) {
    const { supportTicketService } = await import("./supportTicketService.js");
    return supportTicketService.createTicket(userId, { ...ticket, userId });
  },
  async tellOwner(from, subject, message, ticketId) {
    const { notificationService } = await import("./notificationService.js");
    return notificationService.sendAdminTeamMessage(from, subject, message, ticketId);
  },
};

/** Never says a message was sent unless it was saved or reached the owner. */
export async function sendToTeam(input: TeamMessage, sender: Sender, channels: TeamChannels = live): Promise<TeamResult> {
  const { subject, message, category, priority, email } = input;
  if (sender) {
    const ticket = await channels.createTicket(sender.id, { subject, description: message, category, priority, status: "open" });
    // The ticket is saved, so a failed heads-up must not look like a lost message.
    await channels.tellOwner(sender.email ?? "A member", subject, message, ticket.id).catch(() => false);
    return { ok: true, ticketId: ticket.id, message: "Sent. Your message is now a support ticket, and the reply will appear there." };
  }
  if (!email) return { ok: false, status: 400, error: "Please add an email address, so the team can reply." };
  if (!(await channels.tellOwner(email, subject, message, null))) {
    return { ok: false, status: 503, error: "Your message could not be delivered right now. Please try again later." };
  }
  return { ok: true, ticketId: null, message: `Sent. The team will reply to ${email}.` };
}
