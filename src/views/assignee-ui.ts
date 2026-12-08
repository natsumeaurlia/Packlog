import '../css/assignees.css';
import { api, avatarHtml, esc, ICONS, state, toast, toggleAnchoredMenu } from '../api.ts';
import type { ApiData, ApiError } from '../api.ts';

export interface UiPerson {
  id: number;
  user_id?: string;
  name: string;
  avatar_color?: string;
}

/** Extracts hydrated assignees from an issue payload, falling back to single assignee fields. */
export function resolveIssueAssignees(issue: ApiData): UiPerson[] {
  if (Array.isArray(issue?.assignees) && issue.assignees.length > 0) {
    return issue.assignees as UiPerson[];
  }
  if (issue?.assignee_id && issue?.assignee_name) {
    return [{ id: Number(issue.assignee_id), name: String(issue.assignee_name), avatar_color: issue.assignee_color }];
  }
  return [];
}

/** Extracts hydrated reviewers from an issue payload. */
export function resolveIssueReviewers(issue: ApiData): UiPerson[] {
  return Array.isArray(issue?.reviewers) ? (issue.reviewers as UiPerson[]) : [];
}

/** Renders read-only person chips for issue detail metadata rows. */
export function renderPersonChipsHtml(
  people: UiPerson[],
  opts: { variant?: 'assignee' | 'reviewer'; emptyText?: string; showPrimaryTag?: boolean } = {}
): string {
  const { variant = 'assignee', emptyText = '未設定', showPrimaryTag = false } = opts;
  if (people.length === 0) return `<span class="text-muted">${esc(emptyText)}</span>`;
  const chipClass = variant === 'reviewer' ? 'people-chip people-chip-reviewer' : 'people-chip';
  return `<div class="people-chip-list">${people
    .map(
      (p, idx) =>
        `<span class="${chipClass}">${avatarHtml(p.name, p.avatar_color, 'avatar-sm')}<span>${esc(p.name)}</span>${
          showPrimaryTag && idx === 0 && people.length > 1 ? '<span class="people-chip-primary">主</span>' : ''
        }</span>`
    )
    .join('')}</div>`;
}

/** Renders stacked assignee avatars with optional primary name and overflow count. */
export function renderAvatarStackHtml(issue: ApiData, opts: { maxVisible?: number; showName?: boolean } = {}): string {
  const { maxVisible = 3, showName = true } = opts;
  const people = resolveIssueAssignees(issue);
  if (people.length === 0) return '';
  const allNames = people.map((p) => p.name).join(', ');
  const visible = people.slice(0, maxVisible);
  const overflow = people.length - visible.length;
  const stackHtml = `<span class="assignee-avatar-stack" title="${esc(allNames)}">${visible
    .map((p) => avatarHtml(p.name, p.avatar_color, 'avatar-sm'))
    .join('')}${overflow > 0 ? `<span class="assignee-avatar-more">+${overflow}</span>` : ''}</span>`;
  if (!showName) return stackHtml;
  const extraLabel = people.length > 1 ? `<span class="assignee-stack-extra">+${people.length - 1}</span>` : '';
  return `<div class="assignee-stack-wrap" title="${esc(allNames)}">${stackHtml}<span class="assignee-stack-name">${esc(people[0].name)}</span>${extraLabel}</div>`;
}

/** Renders the prominent ball-holder pill used on Issue Detail. */
export function renderBallPillHtml(issue: ApiData): string {
  if (!issue?.ball_holder_id || !issue?.ball_holder_name) {
    return '<span class="ball-holder-pill is-empty">未設定</span>';
  }
  const isMine = Number(issue.ball_holder_id) === Number(state.user?.id);
  return `<span class="ball-holder-pill ${isMine ? 'is-mine' : ''}">${avatarHtml(issue.ball_holder_name, issue.ball_holder_color, 'avatar-sm')}<span>${esc(issue.ball_holder_name)}</span>${
    isMine ? '<span class="ball-mine-tag">あなた</span>' : ''
  }</span>`;
}

/** Renders compact inline ball-holder indicator for Issue List, Board, and Dashboard. */
export function renderBallMiniHtml(issue: ApiData): string {
  if (!issue?.ball_holder_id || !issue?.ball_holder_name) return '';
  const isMine = Number(issue.ball_holder_id) === Number(state.user?.id);
  return `<span class="ball-mini-pill ${isMine ? 'is-mine' : ''}" title="ボール持ち: ${esc(issue.ball_holder_name)}">${avatarHtml(issue.ball_holder_name, issue.ball_holder_color, 'avatar-xs')}<span>ボール: ${esc(issue.ball_holder_name)}</span></span>`;
}

/** Renders compact inline reviewer badge when an issue has reviewers. */
export function renderReviewerMiniHtml(issue: ApiData): string {
  const reviewers = resolveIssueReviewers(issue);
  if (reviewers.length === 0) return '';
  const names = reviewers.map((r) => r.name).join(', ');
  return `<span class="reviewer-mini-badge" title="確認者: ${esc(names)}">${ICONS.eye}<span>確認 ${reviewers.length}</span></span>`;
}

export interface PeoplePickerController {
  setSelected(nextIds: number[]): void;
  getSelected(): number[];
}

interface PeoplePickerOptions {
  members: ApiData[];
  selectedIds: number[];
  variant: 'assignee' | 'reviewer';
  compact?: boolean;
  emptyText?: string;
  onChange?: (nextIds: number[]) => void;
}

/**
 * Mounts an interactive searchable multi-select member picker into `host`.
 * Selection order is preserved so the first assignee remains the primary assignee.
 */
export function mountPeoplePicker(host: HTMLElement, opts: PeoplePickerOptions): PeoplePickerController {
  let selected = [...opts.selectedIds];
  let menuOpen = false;
  let query = '';
  const memberById = new Map<number, ApiData>(opts.members.map((m) => [Number(m.id), m]));

  const closeOnOutsideClick = (e: MouseEvent) => {
    if (!host.contains(e.target as Node)) {
      menuOpen = false;
      document.removeEventListener('click', closeOnOutsideClick, true);
      render();
    }
  };

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    document.removeEventListener('click', closeOnOutsideClick, true);
  }

  function updateSelected(next: number[]) {
    selected = next;
    opts.onChange?.([...selected]);
    render();
  }

  function toggleMember(uid: number) {
    const idx = selected.indexOf(uid);
    if (idx === -1) {
      updateSelected([...selected, uid]);
    } else {
      updateSelected([...selected.slice(0, idx), ...selected.slice(idx + 1)]);
    }
  }

  function render() {
    const chipClass = opts.variant === 'reviewer' ? 'people-chip people-chip-reviewer' : 'people-chip';
    const chipsHtml = selected.length
      ? selected
          .map((uid, idx) => {
            const m = memberById.get(uid);
            const name = m?.name || `#${uid}`;
            const color = m?.avatar_color || '#4655C4';
            return `<span class="${chipClass}" data-chip-uid="${uid}">
              ${avatarHtml(name, color, 'avatar-sm')}
              <span>${esc(name)}</span>
              ${opts.variant === 'assignee' && idx === 0 && selected.length > 1 ? '<span class="people-chip-primary">主</span>' : ''}
              <button type="button" class="people-chip-remove" data-rm-uid="${uid}" aria-label="${esc(name)}を外す">×</button>
            </span>`;
          })
          .join('')
      : `<span class="text-xs text-muted">${esc(opts.emptyText || '未設定')}</span>`;

    const filteredMembers = query
      ? opts.members.filter((m) => `${m.name || ''} ${m.user_id || ''}`.toLowerCase().includes(query.toLowerCase()))
      : opts.members;

    const menuHtml = menuOpen
      ? `<div class="people-picker-menu">
          <input type="text" class="people-picker-search" placeholder="メンバーを検索..." value="${esc(query)}" />
          <div class="people-picker-options">
            ${
              filteredMembers.length
                ? filteredMembers
                    .map((m) => {
                      const uid = Number(m.id);
                      const isSel = selected.includes(uid);
                      return `<button type="button" class="people-picker-item ${isSel ? 'selected' : ''}" data-pick-uid="${uid}">
                        <span class="people-picker-item-left">
                          ${avatarHtml(m.name, m.avatar_color, 'avatar-sm')}
                          <span>${esc(m.name)}</span>
                        </span>
                        <span>${isSel ? ICONS.check : ''}</span>
                      </button>`;
                    })
                    .join('')
                : '<div class="dropdown-empty">該当するメンバーがいません</div>'
            }
          </div>
        </div>`
      : '';

    host.innerHTML = `<div class="people-picker ${opts.compact ? 'people-picker-compact' : ''}">
      <div class="people-chip-list">${chipsHtml}</div>
      <button type="button" class="people-picker-trigger" data-picker-toggle>${ICONS.plus} 追加</button>
      ${menuHtml}
    </div>`;

    host.querySelectorAll<HTMLElement>('[data-rm-uid]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleMember(Number(btn.dataset.rmUid));
      };
    });

    host.querySelector<HTMLElement>('[data-picker-toggle]')!.onclick = (e) => {
      e.stopPropagation();
      if (menuOpen) {
        closeMenu();
        render();
      } else {
        menuOpen = true;
        query = '';
        document.addEventListener('click', closeOnOutsideClick, true);
        render();
        host.querySelector<HTMLInputElement>('.people-picker-search')?.focus();
      }
    };

    const searchIn = host.querySelector<HTMLInputElement>('.people-picker-search');
    if (searchIn) {
      searchIn.onclick = (e) => e.stopPropagation();
      searchIn.oninput = () => {
        query = searchIn.value;
        const pos = searchIn.selectionStart ?? query.length;
        render();
        const nextIn = host.querySelector<HTMLInputElement>('.people-picker-search');
        if (nextIn) {
          nextIn.focus();
          nextIn.setSelectionRange(pos, pos);
        }
      };
      searchIn.onkeydown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeMenu();
          render();
        }
      };
    }

    host.querySelectorAll<HTMLElement>('[data-pick-uid]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleMember(Number(btn.dataset.pickUid));
        host.querySelector<HTMLInputElement>('.people-picker-search')?.focus();
      };
    });
  }

  render();

  return {
    setSelected(nextIds: number[]) {
      selected = [...new Set(nextIds)];
      render();
    },
    getSelected() {
      return [...selected];
    },
  };
}

/** Attaches the 1-click "ボールを渡す" quick-change dropdown to `btn`. */
export function bindBallPassButton(btn: HTMLElement, issue: ApiData, members: ApiData[], onUpdated: () => void): void {
  const assigneeSet = new Set<number>(resolveIssueAssignees(issue).map((p) => p.id));
  const reviewerSet = new Set<number>(resolveIssueReviewers(issue).map((p) => p.id));
  const currentBallId = issue.ball_holder_id ? Number(issue.ball_holder_id) : null;
  const myId = state.user?.id ? Number(state.user.id) : null;

  const sortedMembers = [...members].sort((a, b) => {
    const score = (m: ApiData) => {
      const id = Number(m.id);
      if (id === currentBallId) return 3;
      if (reviewerSet.has(id)) return 0;
      if (assigneeSet.has(id)) return 1;
      return 2;
    };
    return score(a) - score(b);
  });

  btn.onclick = (e: MouseEvent) => {
    const myMember = myId !== null ? members.find((m) => Number(m.id) === myId) : null;
    const quickMeRow =
      myId !== null && myId !== currentBallId && (myMember || state.user?.role === 'admin')
        ? `<div class="dropdown-item" data-pass-ball="${myId}" data-pass-name="${esc(state.user?.name || '')}">
            ${avatarHtml(state.user?.name || '', state.user?.avatar_color, 'avatar-sm')}
            <span><strong>自分に渡す</strong></span>
          </div><div class="dropdown-divider"></div>`
        : '';

    const memberRows = sortedMembers
      .map((m) => {
        const uid = Number(m.id);
        const tag =
          uid === currentBallId
            ? '<span class="ball-dropdown-role-tag is-current">現在</span>'
            : reviewerSet.has(uid)
              ? '<span class="ball-dropdown-role-tag is-reviewer">確認</span>'
              : assigneeSet.has(uid)
                ? '<span class="ball-dropdown-role-tag">担当</span>'
                : '';
        return `<div class="dropdown-item" data-pass-ball="${uid}" data-pass-name="${esc(m.name)}">
          ${avatarHtml(m.name, m.avatar_color, 'avatar-sm')}
          <span>${esc(m.name)}</span>
          ${tag}
        </div>`;
      })
      .join('');

    const clearRow =
      currentBallId !== null
        ? `<div class="dropdown-divider"></div>
           <div class="dropdown-item" data-pass-ball="" data-pass-name="" style="color:#666;">
             <span class="dd-icon">${ICONS.close}</span>未設定にする
           </div>`
        : '';

    const menu = toggleAnchoredMenu(
      e,
      `<div class="dropdown-header"><span>ボールを渡す</span></div>
       ${quickMeRow}
       ${memberRows || '<div class="dropdown-empty">メンバーがいません</div>'}
       ${clearRow}`,
      '225px'
    );
    if (!menu) return;

    menu.querySelectorAll<HTMLElement>('[data-pass-ball]').forEach((el) => {
      el.onclick = async () => {
        menu.remove();
        const raw = el.dataset.passBall || '';
        const nextBallId = raw ? Number(raw) : null;
        const targetName = el.dataset.passName || '';
        try {
          await api(`/api/issues/${encodeURIComponent(issue.issue_key)}/ball`, {
            method: 'PATCH',
            body: { ball_holder_id: nextBallId },
          });
          toast(nextBallId ? `ボールを ${targetName} さんに渡しました` : 'ボール持ちを解除しました');
          onUpdated();
        } catch (err) {
          toast((err as ApiError).message, 'error');
        }
      };
    });
  };
}
