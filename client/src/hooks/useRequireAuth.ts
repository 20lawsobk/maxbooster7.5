import { useAuth } from "./useAuth";
import { useLocation } from "wouter";
import { useEffect } from "react";
import { subscriptionGate } from "@/lib/subscriptionGate";

export function useRequireAuth() {
  const { user, isLoading } = useAuth();
  const [, navigate] = useLocation();

  useEffect(() => {
    if (!isLoading && !user) {
      navigate("/login");
    }
  }, [user, isLoading, navigate]);

  return { user, isLoading };
}

export function useRequireSubscription() {
  const { user, isLoading } = useAuth();
  const [, navigate] = useLocation();

  useEffect(() => {
    if (isLoading) return;
    // Paying accounts, administrators and the demo pass. So does everybody while
    // payment is paused, and for good an account that was made during a pause.
    const gate = subscriptionGate(user as unknown as Parameters<typeof subscriptionGate>[0]);
    if (gate === "login") navigate("/login");
    else if (gate === "pricing") navigate("/pricing");
  }, [user, isLoading, navigate]);

  return { user, isLoading };
}

export function useRequireAdmin() {
  const { user, isLoading } = useAuth();
  const [, navigate] = useLocation();

  useEffect(() => {
    if (!isLoading) {
      if (!user) {
        navigate("/login");
      } else if (user?.role !== "admin") {
        navigate("/dashboard");
      }
    }
  }, [user, isLoading, navigate]);

  return { user, isLoading };
}

export function useRedirectIfAuthenticated() {
  const { user, isLoading } = useAuth();
  const [, navigate] = useLocation();

  useEffect(() => {
    if (!isLoading && user) {
      navigate("/dashboard");
    }
  }, [user, isLoading, navigate]);

  return { user, isLoading };
}
