export function Rabbit({ concerned = false, small = false }: { concerned?: boolean; small?: boolean }) {
  return (
    <span className={`rabbit${concerned ? " rabbit-concerned" : ""}${small ? " rabbit-small" : ""}`} aria-hidden="true">
      <span className="rabbit-ear rabbit-ear-left" />
      <span className="rabbit-ear rabbit-ear-right" />
      <span className="rabbit-head"><span className="rabbit-face" /></span>
    </span>
  );
}
