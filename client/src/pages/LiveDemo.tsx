import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { startDemoSession } from "@/lib/demoSession";

export default function LiveDemo() {
  const { user, isLoading, authenticate } = useAuth();
  const [, navigate] = useLocation();
  const started = useRef(false);
  const [error, setError] = useState("");

  const begin = useCallback(async () => {
    if (started.current || isLoading) return;
    if (user) {
      navigate("/dashboard");
      return;
    }

    started.current = true;
    setError("");
    try {
      await startDemoSession(authenticate);
      navigate("/dashboard");
    } catch (startError) {
      setError(
        startError instanceof Error && startError.message
          ? startError.message
          : "A network error prevented the demo from starting. Please retry.",
      );
      started.current = false;
    }
  }, [authenticate, isLoading, navigate, user]);

  useEffect(() => {
    if (!isLoading) void begin();
  }, [begin, isLoading]);

  return (
    <main className="mx-auto flex min-h-[70vh] max-w-xl flex-col items-center justify-center gap-4 p-6 text-center">
      {error ? (
        <>
          <h1 className="text-2xl font-semibold">Live demo unavailable</h1>
          <p role="alert" className="text-muted-foreground">{error}</p>
          <Button type="button" onClick={() => void begin()} disabled={isLoading}>
            Try again
          </Button>
        </>
      ) : (
        <>
          <h1 className="text-2xl font-semibold">Opening the live demo</h1>
          <p role="status" className="text-muted-foreground">
            Starting a read-only session with shared demo data…
          </p>
        </>
      )}
    </main>
  );
}
