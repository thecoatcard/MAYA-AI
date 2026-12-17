export function BottomEmpty({ title, description }: { title: string; description: string }) {
  return <div className="bottom-empty"><h3>{title}</h3><p>{description}</p></div>;
}
