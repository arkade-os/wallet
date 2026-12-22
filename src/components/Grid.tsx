export default function Grid({ children }: { children: React.ReactNode }) {
  const style: React.CSSProperties = {
    gridTemplateColumns: '4fr 2fr 4fr',
    display: 'grid',
    width: '100%',
  }
  return <div style={style}>{children}</div>
}
