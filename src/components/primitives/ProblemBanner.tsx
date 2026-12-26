import { AlertTriangle } from "lucide-react";

export function ProblemBanner({ title, message }: { title: string; message: string }) {
  return (
    <div className="problem-banner" role="status">
      <AlertTriangle size={15} />
      <div>
        <strong>{title}</strong>
        <p>{message}</p>
      </div>
    </div>
  );
}
