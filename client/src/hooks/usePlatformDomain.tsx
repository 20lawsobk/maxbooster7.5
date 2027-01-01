import { useQuery } from "@tanstack/react-query";

/**
 * The domain store addresses live on, as the server is set up right now.
 *
 * `storeDomain` is that domain: a store's own address is name.domain, and it
 * needs nothing else. `domain` is the same domain only while an artist's own
 * domain can also be connected (that needs the address domains are pointed
 * at); `null` there means own domains are switched off. `registration` is
 * true only while a new domain would really be registered for the artist.
 */
export function usePlatformDomain(): {
  domain: string | null;
  storeDomain: string | null;
  registration: boolean;
  loading: boolean;
} {
  const { data, isLoading } = useQuery<{
    platformDomain?: string | null;
    machineConnected?: boolean;
    registration?: boolean;
  }>({
    queryKey: ["/api/domain-registrar/config"],
    queryFn: async () => {
      const response = await fetch("/api/domain-registrar/config", { credentials: "include" });
      return response.ok ? response.json() : { platformDomain: null };
    },
    staleTime: 5 * 60_000,
  });
  const storeDomain = data?.platformDomain ?? null;
  const ownDomains = storeDomain !== null && data?.machineConnected === true;
  return {
    domain: ownDomains ? storeDomain : null,
    storeDomain,
    registration: ownDomains && data?.registration === true,
    loading: isLoading,
  };
}

export function CustomAddressesOff() {
  return (
    <div className="rounded-lg border p-4 text-sm text-muted-foreground" data-testid="custom-addresses-off">
      Custom store addresses are switched off right now. Your store link works as usual.
    </div>
  );
}
