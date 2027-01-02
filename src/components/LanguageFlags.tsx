export function UkFlag({ className = "lang-flag" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 16"
      width="18"
      height="12"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="24" height="16" fill="#012169" />
      <path d="M0 0l24 16M24 0L0 16" stroke="#FFFFFF" strokeWidth="3.2" />
      <path d="M0 0l24 16M24 0L0 16" stroke="#C8102E" strokeWidth="1.6" />
      <path d="M12 0v16M0 8h24" stroke="#FFFFFF" strokeWidth="5.2" />
      <path d="M12 0v16M0 8h24" stroke="#C8102E" strokeWidth="3" />
    </svg>
  );
}

export function FranceFlag({ className = "lang-flag" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 16"
      width="18"
      height="12"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="8" height="16" x="0" fill="#002395" />
      <rect width="8" height="16" x="8" fill="#FFFFFF" />
      <rect width="8" height="16" x="16" fill="#ED2939" />
    </svg>
  );
}
