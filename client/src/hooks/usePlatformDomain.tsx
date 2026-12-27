import { useQuery } from "@tanstack/react-query";

/**
 * The domain store addresses live on, as the server is set up right now.
 * `null` means custom store addresses are switched off.
 */
export function usePlatformDomain(): { domain: string | null; loading: boolean } {
  const { data, isLoading } = useQuery<{ platformDomain?: string | null }>({
    queryKey: ["/api/domain-registrar/config"],
    queryFn: async () => {
      const response = await fetch("/api/domain-registrar/config", { credentials: "include" });
      return response.ok ? response.json() : { platformDomain: null };
    },
    staleTime: 5 * 60_000,
  });
  return { domain: data?.platformDomain ?? null, loading: isLoading };
}

export function CustomAddressesOff() {
  return (
    <div className="rounded-lg border p-4 text-sm text-muted-foreground" data-testid="custom-addresses-off">
      Custom store addresses are switched off right now. Your store link works as usual.
    </div>
  );
}
