import { formatMoney } from "../lib/format";
import type { MoneyMicros } from "../api/types";

export function MoneyCell({
  micros,
  estimated = false,
}: {
  micros: MoneyMicros | undefined;
  estimated?: boolean;
}) {
  const m = formatMoney(micros);
  if (m.unknown) {
    return (
      <span className="money money-unknown" title="Value not observed">
        unknown
      </span>
    );
  }
  return (
    <span
      className={estimated ? "money money-estimated" : "money"}
      title={estimated ? "Estimated, not billed" : "Metered / reported"}
    >
      {m.label}
      {estimated ? <span className="tag-est"> est.</span> : null}
    </span>
  );
}
