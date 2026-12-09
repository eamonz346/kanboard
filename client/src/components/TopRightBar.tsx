export interface TopRightBarProps {
  /** 当前是否停在「团队待办」上。 */
  isTodo: boolean;
  disabled: boolean;
  /** 常驻提示文字（切换失败等），无提示时传空串。 */
  notice: string;
  /** 是否显示远端成员的鼠标位置（选区始终显示）。 */
  showCursors: boolean;
  /** 当前登录用户的显示名（来自 Authelia，只读）。 */
  displayName: string;
  onToggleTodo: () => void;
  onToggleCursors: () => void;
}

/** 头像里显示名字首字（按码点切分，避免把代理对劈开）。 */
const toInitial = (name: string): string => {
  const [first] = Array.from(name.trim());
  return first === undefined ? '' : first.toUpperCase();
};

/** 官方 renderTopRightUI 插槽里的自定义 UI：登录身份（只读）+ 远程光标开关 + 待办切换。 */
export function TopRightBar({
  isTodo,
  disabled,
  notice,
  showCursors,
  displayName,
  onToggleTodo,
  onToggleCursors,
}: TopRightBarProps) {
  const initial = toInitial(displayName);

  return (
    <div className="top-right-bar" onKeyDown={(event) => event.stopPropagation()}>
      {notice !== '' && <span className="top-right-bar__notice">{notice}</span>}

      <div className="top-right-bar__group">
        <span className="top-right-bar__item top-right-bar__item--static">
          <span className="top-right-bar__avatar" aria-hidden="true">
            {initial === '' ? '?' : initial}
          </span>
          <span className="top-right-bar__name">{displayName === '' ? '未登录' : displayName}</span>
        </span>

        <span className="top-right-bar__divider" aria-hidden="true" />

        <button
          type="button"
          className="top-right-bar__item"
          aria-label="远程光标"
          aria-pressed={showCursors}
          onClick={onToggleCursors}
          disabled={disabled}
        >
          <svg
            className="top-right-bar__icon"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 2.5v10l2.7-2.5 1.7 3.9 1.6-.7-1.7-3.8H12L4 2.5z" />
          </svg>
          <span
            className={showCursors ? 'top-right-bar__switch top-right-bar__switch--on' : 'top-right-bar__switch'}
            aria-hidden="true"
          >
            <span className="top-right-bar__thumb" />
          </span>
        </button>
      </div>

      <button
        type="button"
        className={isTodo ? 'top-right-bar__action top-right-bar__action--active' : 'top-right-bar__action'}
        aria-label={isTodo ? '返回白板' : '团队待办'}
        onClick={onToggleTodo}
        disabled={disabled}
      >
        {isTodo ? (
          <svg
            className="top-right-bar__icon"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M9.5 3.5 5 8l4.5 4.5" />
            <path d="M5.5 8H13" />
          </svg>
        ) : (
          <svg
            className="top-right-bar__icon"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
            <path d="M5.5 8.2 7.2 9.9l3.3-3.6" />
          </svg>
        )}
      </button>
    </div>
  );
}
