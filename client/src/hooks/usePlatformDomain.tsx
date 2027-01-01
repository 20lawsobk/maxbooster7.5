import { useQuery } from "@tanstack/react-query";

/**
 * The domain store addresses live on, as the server is set up right now.
 *
 * `storeDomain` is that domain: every store has an address of its own on it
 * (name.domain). `domain` is the same domain only while an artist's own
 * domain can also be connected, which needs the platform's DNS machine;
 * `null` there means custom store addresses are switched off.
 */
export function usePlatformDomain(): { domain: string | null; storeDomain: string | null; loading: boolean } {
  const { data, isLoading } = useQuery<{ platformDomain?: string | null; machineConnected?: boolean }>({
    queryKey: ["/api/domain-registrar/config"],
    queryFn: async () => {
      const response = await fetch("/api/domain-registrar/config", { credentials: "include" });
      return response.ok ? response.json() : { platformDomain: null };
    },
    staleTime: 5 * 60_000,
  });
  const storeDomain = data?.platformDomain ?? null;
  return { domain: data?.machineConnected === true ? storeDomain : null, storeDomain, loading: isLoading };
}

export function CustomAddressesOff() {
  return (
    <div className="rounded-lg border p-4 text-sm text-muted-foreground" data-testid="custom-addresses-off">
      Custom store addresses are switched off right now. Your store link works as usual.
    </div>
  );
}
