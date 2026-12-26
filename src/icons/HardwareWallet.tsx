export default function HardwareWalletIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth={1.8}
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <rect width='20' height='14' x='2' y='5' rx='2.5' />
      <rect width='6' height='5' x='5.5' y='8.5' rx='1' />
      <path d='M8.5 8.5v5M15 9.5h3.5M15 12.5h3.5' />
    </svg>
  )
}
