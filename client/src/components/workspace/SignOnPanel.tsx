import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface SsoConfig {
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
  isActive: boolean;
  autoJoin: boolean;
  verifiedDomains: string[];
  domainVerification: { recordPrefix: string; value: string };
  scimEnabled: boolean;
}

export function SignOnPanel({ workspaceId }: { workspaceId: string }) {
  const base = `/api/workspace/${workspaceId}`;
  const key = [`${base}/sso/config`];
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, isError } = useQuery<{ config: SsoConfig | null }>({
    queryKey: key,
  });
  const config = data?.config ?? null;
  const [issuer, setIssuer] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [autoJoin, setAutoJoin] = useState(false);
  const [domain, setDomain] = useState("");
  const [scim, setScim] = useState<{ token: string; endpoint: string } | null>(
    null,
  );

  useEffect(() => {
    if (!config) return;
    setIssuer(config.issuer);
    setClientId(config.clientId);
    setAutoJoin(config.autoJoin);
  }, [config]);

  const action = useMutation({
    mutationFn: async (input: {
      method: "PUT" | "POST";
      path: string;
      body?: unknown;
      done: string;
    }) => ({
      done: input.done,
      body: await (
        await apiRequest(input.method, `${base}/${input.path}`, input.body)
      ).json(),
    }),
    onSuccess: ({ done, body }) => {
      if (body.token) setScim({ token: body.token, endpoint: body.endpoint });
      setClientSecret("");
      toast({ title: done });
      return queryClient.invalidateQueries({ queryKey: key });
    },
    onError: (error: Error) =>
      toast({
        title: "Not saved",
        description: error.message,
        variant: "destructive",
      }),
  });

  if (isLoading) return <p className="text-sm">Loading…</p>;
  if (isError)
    return (
      <p role="alert" className="text-sm text-destructive">
        Sign-on settings could not be loaded.
      </p>
    );

  return (
    <div className="max-w-xl space-y-8">
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          action.mutate({
            method: "PUT",
            path: "sso/config",
            body: {
              provider: "oidc",
              issuer: issuer.trim(),
              clientId: clientId.trim(),
              autoJoin,
              ...(clientSecret ? { clientSecret } : {}),
            },
            done: "Identity provider saved",
          });
        }}
      >
        <h3 className="font-semibold">Identity provider</h3>
        <p className="text-sm text-muted-foreground">
          Works with any OpenID Connect provider, such as Okta, Microsoft Entra
          or Google Workspace. Use this redirect address there:{" "}
          <code className="break-all">
            {window.location.origin}/api/sso/callback
          </code>
        </p>
        <div className="space-y-1">
          <Label htmlFor="sso-issuer">Issuer URL</Label>
          <Input
            id="sso-issuer"
            type="url"
            required
            value={issuer}
            onChange={(event) => setIssuer(event.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="sso-client">Client ID</Label>
          <Input
            id="sso-client"
            required
            value={clientId}
            onChange={(event) => setClientId(event.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="sso-secret">Client secret</Label>
          <Input
            id="sso-secret"
            type="password"
            autoComplete="off"
            placeholder={config?.hasClientSecret ? "Saved" : ""}
            value={clientSecret}
            onChange={(event) => setClientSecret(event.target.value)}
          />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={autoJoin}
            onChange={(event) => setAutoJoin(event.target.checked)}
          />
          Add people to this workspace when they first sign in
        </label>
        <Button type="submit" disabled={action.isPending}>
          Save
        </Button>
      </form>

      {config && (
        <>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              action.mutate({
                method: "POST",
                path: "sso/domains/verify",
                body: { domain: domain.trim() },
                done: "Domain verified",
              });
            }}
          >
            <h3 className="font-semibold">Email domains</h3>
            <p className="text-sm">
              Verified:{" "}
              {config.verifiedDomains.length
                ? config.verifiedDomains.join(", ")
                : "none yet"}
            </p>
            <p className="text-sm text-muted-foreground">
              Add a TXT record at{" "}
              <code>
                {config.domainVerification.recordPrefix}.
                {domain.trim() || "example.com"}
              </code>{" "}
              with the value{" "}
              <code className="break-all">
                {config.domainVerification.value}
              </code>
            </p>
            <Label htmlFor="sso-domain">Domain</Label>
            <Input
              id="sso-domain"
              required
              value={domain}
              onChange={(event) => setDomain(event.target.value)}
            />
            <Button type="submit" variant="outline" disabled={action.isPending}>
              Check record
            </Button>
          </form>

          <section className="space-y-3">
            <h3 className="font-semibold">
              Single sign-on is {config.isActive ? "on" : "off"}
            </h3>
            <div className="flex flex-wrap gap-2">
              <Button
                variant={config.isActive ? "outline" : "default"}
                disabled={action.isPending}
                onClick={() =>
                  action.mutate({
                    method: "POST",
                    path: config.isActive ? "sso/disable" : "sso/enable",
                    done: config.isActive
                      ? "Single sign-on turned off"
                      : "Single sign-on turned on",
                  })
                }
              >
                Turn {config.isActive ? "off" : "on"}
              </Button>
              <Button
                variant="outline"
                disabled={action.isPending}
                onClick={() =>
                  action.mutate({
                    method: "POST",
                    path: "sso/test",
                    done: "The provider responded correctly",
                  })
                }
              >
                Test provider
              </Button>
            </div>
          </section>

          <section className="space-y-3">
            <h3 className="font-semibold">
              Automatic membership (SCIM) is {config.scimEnabled ? "on" : "off"}
            </h3>
            {scim && (
              <div className="space-y-1 rounded border p-3 text-sm">
                <p>Copy this token now. It is not shown again.</p>
                <code className="block break-all">{scim.token}</code>
                <p>
                  Endpoint:{" "}
                  <code className="break-all">
                    {window.location.origin}
                    {scim.endpoint}
                  </code>
                </p>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={action.isPending}
                onClick={() =>
                  action.mutate({
                    method: "POST",
                    path: config.scimEnabled
                      ? "scim/rotate-token"
                      : "scim/enable",
                    done: "New SCIM token created",
                  })
                }
              >
                {config.scimEnabled ? "Replace token" : "Turn on"}
              </Button>
              {config.scimEnabled && (
                <Button
                  variant="ghost"
                  disabled={action.isPending}
                  onClick={() => {
                    setScim(null);
                    action.mutate({
                      method: "POST",
                      path: "scim/disable",
                      done: "SCIM turned off",
                    });
                  }}
                >
                  Turn off
                </Button>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
