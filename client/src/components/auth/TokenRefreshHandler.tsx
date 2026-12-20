import { useEffect, useRef, useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, setAuthToken } from "@/lib/queryClient";
import { useAuth } from "@/hooks/useAuth";

export type TokenRefreshOutcome =
  | "token_refresh_successful"
  | "token_refresh_failed"
  | "token_expired_during_operation"
  | "token_revoked_by_provider"
  | "token_scope_insufficient"
  | "provider_api_error"
  | "reauth_required"
  | "session_valid";

interface TokenRefreshResult {
  success: boolean;
  outcome: TokenRefreshOutcome;
  expiresAt?: string;
  message?: string;
}

interface TokenRefreshHandlerProps {
  refreshInterval?: number;
  onRefreshSuccess?: (result: TokenRefreshResult) => void;
  onRefreshFailure?: (result: TokenRefreshResult) => void;
  onReauthRequired?: () => void;
  silentRefresh?: boolean;
}

export function TokenRefreshHandler({
  refreshInterval = 5 * 60 * 1000,
  onRefreshSuccess,
  onRefreshFailure,
  onReauthRequired,
  silentRefresh = true,
}: TokenRefreshHandlerProps) {
  const { user } = useAuth();
  const { toast } = useToast();
  useQueryClient();
  // Use refs so identity never changes between renders
  const isRefreshingRef = useRef(false);
  const lastRefreshAtRef = useRef<number>(0);
  const [_lastRefresh, setLastRefresh] = useState<Date | null>(null);
  const userId = user?.id ?? null;

  // Stable callback — keyed on userId so object-reference updates never trigger redundant refreshes
  const handleTokenRefresh =
    useCallback(async (): Promise<TokenRefreshResult> => {
      if (!userId || isRefreshingRef.current) {
        return { success: true, outcome: "session_valid" };
      }

      isRefreshingRef.current = true;

      try {
        const response = await apiRequest("POST", "/api/auth/refresh-token");
        const data = await response.json();

        if (data.success) {
          lastRefreshAtRef.current = Date.now();
          setLastRefresh(new Date());
          if (data.sessionToken) {
            setAuthToken(data.sessionToken);
          }
          const result: TokenRefreshResult = {
            success: true,
            outcome: "token_refresh_successful",
            expiresAt: data.expiresAt,
            message: data.message,
          };
          onRefreshSuccess?.(result);
          return result;
        } else {
          const outcome: TokenRefreshOutcome =
            data.action === "reauth_required"
              ? "reauth_required"
              : data.error === "session_expired"
                ? "token_expired_during_operation"
                : "token_refresh_failed";

          const result: TokenRefreshResult = {
            success: false,
            outcome,
            message: data.message,
          };

          if (outcome === "reauth_required") {
            onReauthRequired?.();
            if (!silentRefresh) {
              toast({
                title: "Session Expired",
                description: "Please sign in again to continue.",
                variant: "destructive",
              });
            }
          } else {
            onRefreshFailure?.(result);
          }

          return result;
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to refresh token";
        const result: TokenRefreshResult = {
          success: false,
          outcome: "provider_api_error",
          message,
        };

        if (!silentRefresh) {
          onRefreshFailure?.(result);
        }

        return result;
      } finally {
        isRefreshingRef.current = false;
      }
      // Intentionally omit isRefreshingRef — refs are stable and don't need listing.
      // onRefresh*/onReauth*/silentRefresh/toast/queryClient are safe to omit since
      // they are either stable refs or the effect only cares about userId/refreshInterval.
       
    }, [userId]);

  useEffect(() => {
    if (!userId) return;

    handleTokenRefresh();

    const id = setInterval(handleTokenRefresh, refreshInterval);
    return () => clearInterval(id);
  }, [userId, refreshInterval, handleTokenRefresh]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && userId) {
        // Avoid redundant refresh storms when quickly switching tabs (< 60s since last refresh)
        if (Date.now() - lastRefreshAtRef.current >= 60_000) {
          handleTokenRefresh();
        }
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [userId, handleTokenRefresh]);

  return null;
}

export function useTokenRefresh() {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastOutcome, setLastOutcome] = useState<TokenRefreshOutcome | null>(
    null,
  );

  const refreshToken = useCallback(async (): Promise<TokenRefreshResult> => {
    setIsRefreshing(true);
    try {
      const response = await apiRequest("POST", "/api/auth/refresh-token");
      const data = await response.json();

      const outcome: TokenRefreshOutcome = data.success
        ? "token_refresh_successful"
        : data.action === "reauth_required"
          ? "reauth_required"
          : "token_refresh_failed";

      setLastOutcome(outcome);
      return {
        success: data.success,
        outcome,
        expiresAt: data.expiresAt,
        message: data.message,
      };
    } catch (error) {
      setLastOutcome("provider_api_error");
      return {
        success: false,
        outcome: "provider_api_error",
        message:
          error instanceof Error ? error.message : "Failed to refresh token",
      };
    } finally {
      setIsRefreshing(false);
    }
  }, []);

  return {
    refreshToken,
    isRefreshing,
    lastOutcome,
  };
}

export default TokenRefreshHandler;
