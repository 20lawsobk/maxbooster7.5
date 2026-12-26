import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

interface RowProblem {
  line: number | null;
  errors: string[];
}
interface Preview {
  totalRows: number;
  validRows: number;
  rejectedRows: number;
  alreadyImported: boolean;
  mapping: Record<string, string>;
  errors: RowProblem[];
}
interface ImportRecord {
  id: string;
  filename: string;
  status: "queued" | "completed" | "failed";
  rowsImported: number;
  rowsRejected: number;
  errors: RowProblem[];
}
interface SummaryRow {
  source: string;
  currency: string;
  month: string;
  amount: string;
}

const KEY = "/api/royalties/imports";

export function StatementImport() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);

  const imports = useQuery<{ imports: ImportRecord[] }>({
    queryKey: [KEY],
    refetchInterval: (query) =>
      query.state.data?.imports.some((item) => item.status === "queued")
        ? 5000
        : false,
  });
  const summary = useQuery<{ rows: SummaryRow[] }>({
    queryKey: [`${KEY}/summary`],
  });
  const form = (selected: File) => {
    const data = new FormData();
    data.append("file", selected);
    return data;
  };
  const onError = (error: Error) =>
    toast({
      title: "Statement not imported",
      description: error.message,
      variant: "destructive",
    });
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: [KEY] }),
      queryClient.invalidateQueries({ queryKey: [`${KEY}/summary`] }),
    ]);

  const check = useMutation({
    mutationFn: async (selected: File): Promise<Preview> =>
      (await apiRequest("POST", `${KEY}/preview`, form(selected))).json(),
    onSuccess: setPreview,
    onError,
  });
  const start = useMutation({
    mutationFn: (selected: File) => apiRequest("POST", KEY, form(selected)),
    onSuccess: () => {
      setFile(null);
      setPreview(null);
      toast({ title: "Import started" });
      return refresh();
    },
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: string) => apiRequest("DELETE", `${KEY}/${id}`),
    onSuccess: refresh,
    onError,
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Import statements from other distributors</CardTitle>
        <CardDescription>
          Upload a CSV to see past earnings here. Imported amounts are for your
          records only and do not change your payout balance.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="space-y-3">
          <input
            aria-label="Royalty statement CSV"
            type="file"
            accept=".csv,text/csv"
            onChange={(event) => {
              const selected = event.target.files?.[0] ?? null;
              setFile(selected);
              setPreview(null);
              if (selected) check.mutate(selected);
            }}
          />
          {check.isPending && <p className="text-sm">Checking the file…</p>}
          {preview && file && (
            <div className="space-y-2 text-sm">
              <p>
                {preview.validRows} of {preview.totalRows} rows can be imported.
              </p>
              {preview.errors.length > 0 && (
                <ul className="max-h-40 list-disc overflow-auto pl-5 text-muted-foreground">
                  {preview.errors.map((problem) => (
                    <li key={problem.line}>
                      Line {problem.line}: {problem.errors.join("; ")}
                    </li>
                  ))}
                </ul>
              )}
              {preview.alreadyImported ? (
                <p>You have already imported this file.</p>
              ) : (
                <Button
                  disabled={start.isPending || preview.validRows === 0}
                  onClick={() => start.mutate(file)}
                >
                  Import {preview.validRows} rows
                </Button>
              )}
            </div>
          )}
        </div>

        {imports.isError && (
          <p role="alert" className="text-sm text-destructive">
            Past imports could not be loaded.
          </p>
        )}
        {imports.data && imports.data.imports.length > 0 && (
          <ul className="divide-y text-sm">
            {imports.data.imports.map((item) => (
              <li
                key={item.id}
                className="flex items-center justify-between gap-3 py-2"
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">
                    {item.filename}
                  </span>
                  <span className="text-muted-foreground">
                    {item.status === "queued"
                      ? "Importing…"
                      : item.status === "failed"
                        ? (item.errors[0]?.errors[0] ?? "Failed")
                        : `${item.rowsImported} rows imported, ${item.rowsRejected} skipped`}
                  </span>
                </span>
                {item.status !== "queued" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(item.id)}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}

        {summary.data && summary.data.rows.length > 0 && (
          <div className="max-h-80 overflow-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr>
                  <th className="py-1">Month</th>
                  <th>Source</th>
                  <th className="text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {summary.data.rows.map((row) => (
                  <tr key={`${row.month}-${row.source}-${row.currency}`}>
                    <td className="py-1">{row.month}</td>
                    <td>{row.source}</td>
                    <td className="text-right tabular-nums">
                      {Number(row.amount).toFixed(2)} {row.currency}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
