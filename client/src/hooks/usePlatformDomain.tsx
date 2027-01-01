import { useQuery } from "@tanstack/react-query";

/** Which parts of Max Booster's own DNS system are answering, as measured by the server. */
export interface DnsSystemParts {
  addressSet: boolean;
  nameserver: boolean;
  names: boolean;
  handedOver: boolean;
  front: boolean;
  /** The nameserver built into the app answers for the store domain. */
  inApp: boolean;
  /** The saved address is the app's own website entrance, where no DNS question gets in. */
  webEntrance: boolean;
  checkedAt: string | null;
}

/**
 * The domain store addresses live on, as the server is set up right now.
 *
 * `storeDomain` is that domain: a store's own address is name.domain, and it
 * needs nothing else. `domain` is the same domain only while an artist's own
 * domain can also be connected: that needs Max Booster's own DNS system to be
 * answering, which the server measures from outside rather than reading from
 * a setting. `null` there means own domains are not offered. `registration`
 * is true only while a new domain would really be registered for the artist.
 * `dnsSystem` says which parts answer, for whoever runs the platform.
 */
export function usePlatformDomain(): {
  domain: string | null;
  storeDomain: string | null;
  registration: boolean;
  dnsSystem: DnsSystemParts | null;
  loading: boolean;
} {
  const { data, isLoading } = useQuery<{
    platformDomain?: string | null;
    machineConnected?: boolean;
    registration?: boolean;
    dnsSystem?: DnsSystemParts | null;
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
    dnsSystem: storeDomain !== null ? (data?.dnsSystem ?? null) : null,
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
