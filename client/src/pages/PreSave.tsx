import { useEffect, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "wouter";
import { apiRequest } from "@/lib/queryClient";

interface Campaign {
  title: string;
  imageUrl: string | null;
  artistName: string;
  description: string;
  collectEmails: boolean;
  platforms: { id: string; name: string; url: string | null }[];
  socialLinks: { platform: string; url: string }[];
  theme: { primaryColor: string; backgroundColor: string; textColor: string; buttonStyle: string };
}

const corners: Record<string, string> = { square: "0", rounded: "0.5rem", pill: "9999px" };

/** The public page behind an artist's pre-save link. */
export default function PreSave() {
  const { slug } = useParams<{ slug: string }>();
  const address = `/api/distribution/hyperfollow/${encodeURIComponent(slug)}`;
  const [email, setEmail] = useState("");
  const [signup, setSignup] = useState<"idle" | "sending" | "done" | "failed">("idle");
  const { data: campaign, isLoading, isError } = useQuery<Campaign>({
    queryKey: [address],
    queryFn: async () => {
      const response = await fetch(address);
      if (!response.ok) throw new Error("Not found");
      return response.json();
    },
    retry: false,
    meta: { silentError: true }, // the page itself says what is wrong
  });
  const found = !!campaign;
  const track = (body: object) => apiRequest("POST", `${address}/track`, body);
  useEffect(() => {
    // Counting a visit must never get in a fan's way.
    if (found) track({ eventType: "pageView" }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [found, address]);

  if (isLoading) {
    return <main className="min-h-screen flex items-center justify-center" aria-busy="true"><p>Loading…</p></main>;
  }
  if (isError || !campaign) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6 text-center">
        <div>
          <h1 className="text-2xl font-bold">This page isn't available</h1>
          <p className="mt-2 text-muted-foreground">The link may be wrong, or the artist removed the page.</p>
        </div>
      </main>
    );
  }

  const { theme } = campaign;
  const button = { backgroundColor: theme.primaryColor, color: theme.textColor, borderRadius: corners[theme.buttonStyle] };
  const ready = campaign.platforms.filter((item) => item.url);
  const signUp = async (event: FormEvent) => {
    event.preventDefault();
    setSignup("sending");
    try {
      await track({ eventType: "emailSignup", email });
      setSignup("done");
    } catch {
      setSignup("failed");
    }
  };

  return (
    <main className="min-h-screen px-6 py-12" style={{ backgroundColor: theme.backgroundColor, color: theme.textColor }}>
      <div className="mx-auto max-w-md space-y-6 text-center">
        {campaign.imageUrl && (
          <img src={campaign.imageUrl} alt={`Cover of ${campaign.title}`} className="mx-auto aspect-square w-64 rounded-lg object-cover" />
        )}
        <div>
          <h1 className="text-3xl font-bold">{campaign.title}</h1>
          <p className="text-lg opacity-90">{campaign.artistName}</p>
        </div>
        {campaign.description && <p className="whitespace-pre-line opacity-90">{campaign.description}</p>}
        <div className="space-y-3">
          {ready.map((item) => (
            <a key={item.id} href={item.url!} target="_blank" rel="noopener noreferrer" style={button}
              className="block px-6 py-3 font-semibold" data-testid={`link-${item.id}`}
              onClick={() => { track({ eventType: "platformClick", platform: item.id }).catch(() => undefined); }}>
              {item.name}
            </a>
          ))}
          {ready.length === 0 && <p className="opacity-90">Links to music services will appear here soon.</p>}
        </div>
        {campaign.collectEmails && (signup === "done" ? (
          <p role="status">Thank you. {campaign.artistName} can now tell you when it's out.</p>
        ) : (
          <form onSubmit={signUp} className="space-y-3">
            <label htmlFor="fan-email" className="block font-medium">Hear about it when it's out</label>
            <input id="fan-email" type="email" required maxLength={254} autoComplete="email" value={email}
              onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com"
              className="w-full rounded border px-3 py-2 text-black bg-white" />
            <button type="submit" disabled={signup === "sending"} style={button} className="w-full px-6 py-3 font-semibold">
              {signup === "sending" ? "Sending…" : "Keep me posted"}
            </button>
            <p className="text-sm opacity-80">Your email address is shared with {campaign.artistName} only.</p>
            {signup === "failed" && <p role="alert">That didn't work. Please try again.</p>}
          </form>
        ))}
        {campaign.socialLinks.length > 0 && (
          <p className="flex flex-wrap justify-center gap-4">
            {campaign.socialLinks.map((item) => (
              <a key={item.url} href={item.url} target="_blank" rel="noopener noreferrer" className="capitalize underline">{item.platform}</a>
            ))}
          </p>
        )}
      </div>
    </main>
  );
}
