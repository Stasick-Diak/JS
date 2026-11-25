import { z } from 'zod';

const RoomInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  players: z.number(),
  max: z.number()
});

const RoomsListSchema = z.array(RoomInfoSchema);
export type RoomInfo = z.infer<typeof RoomInfoSchema>;

export interface JoinRoomDetail {
  readonly name: string;
  readonly room: RoomInfo;
}

export class Lobby extends EventTarget {
  private readonly container: HTMLElement;
  private readonly list: HTMLUListElement;
  private readonly input: HTMLInputElement;
  private readonly btn: HTMLButtonElement;
  private readonly newRoomInput: HTMLInputElement;
  private readonly createBtn: HTMLButtonElement;

  private pollInterval: number | null = null;
  private abortController: AbortController | null = null;
  private selectedRoom: RoomInfo | null = null;

  constructor() {
    super();
    this.container = this.getEl<HTMLElement>('lobby-screen');
    this.list = this.getEl<HTMLUListElement>('rooms-list');
    this.input = this.getEl<HTMLInputElement>('player-name');
    this.btn = this.getEl<HTMLButtonElement>('btn-join');
    this.newRoomInput = this.getEl<HTMLInputElement>('new-room-name');
    this.createBtn = this.getEl<HTMLButtonElement>('btn-create-room');

    this.input.addEventListener('input', () => {
      this.btn.disabled = !this.selectedRoom || this.input.value.trim() === '';
    });

    this.createBtn.addEventListener('click', () => void this.handleCreateRoom());

    this.btn.addEventListener('click', () => {
      if (!this.selectedRoom || !this.input.value.trim()) return;
      this.hide();
      const detail: JoinRoomDetail = {
        name: this.input.value.trim(),
        room: this.selectedRoom
      };
      this.dispatchEvent(new CustomEvent<JoinRoomDetail>('join', { detail }));
    });
  }

  private getEl<T extends HTMLElement>(id: string): T {
    const el = document.getElementById(id);
    if (!el) throw new Error(`Missing required DOM element #${id}`);
    return el as T; // перевірений на null DOM-елемент за відомим id
  }

  private async handleCreateRoom(): Promise<void> {
    const name = this.newRoomInput.value.trim();
    if (!name) return;
    try {
      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, maxPlayers: 4 })
      });
      if (res.ok) {
        this.newRoomInput.value = '';
        const raw: unknown = await res.json();
        const parsed = RoomInfoSchema.safeParse(raw);
        if (parsed.success) {
          this.selectedRoom = parsed.data;
          await this.fetchRooms();
          this.btn.disabled = this.input.value.trim() === '';
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('Не вдалося створити кімнату:', msg);
    }
  }

  show(): void {
    this.container.classList.remove('hidden');
    this.startPolling();
  }

  hide(): void {
    this.container.classList.add('hidden');
    this.stopPolling();
  }

  startPolling(): void {
    void this.fetchRooms();
    this.pollInterval = window.setInterval(() => void this.fetchRooms(), 2000);
  }

  stopPolling(): void {
    if (this.pollInterval !== null) clearInterval(this.pollInterval);
    if (this.abortController) this.abortController.abort();
  }

  async fetchRooms(): Promise<void> {
    if (this.abortController) this.abortController.abort();
    this.abortController = new AbortController();

    const timeoutSignal = AbortSignal.timeout(3000);
    const combinedSignal = AbortSignal.any([this.abortController.signal, timeoutSignal]);

    try {
      const res = await fetch('/api/rooms', { signal: combinedSignal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw: unknown = await res.json();
      const parsed = RoomsListSchema.safeParse(raw);
      if (parsed.success) {
        this.renderRooms(parsed.data);
      }
    } catch (e: unknown) {
      if (e instanceof Error && e.name !== 'AbortError') {
        console.warn('Помилка оновлення лобі:', e.message);
      }
    }
  }

  renderRooms(rooms: readonly RoomInfo[]): void {
    if (this.selectedRoom) {
      const stillExists = rooms.find((r) => r.id === this.selectedRoom?.id);
      this.selectedRoom = stillExists ?? null;
    }

    this.list.innerHTML = '';
    if (rooms.length === 0) {
      this.list.innerHTML = '<li style="color:#64748b;">Немає активних кімнат</li>';
      this.btn.disabled = true;
      return;
    }

    rooms.forEach((room) => {
      const li = document.createElement('li');
      li.textContent = `${room.name} [${room.players}/${room.max}]`;
      li.style.cursor = 'pointer';
      li.style.padding = '6px 8px';
      li.style.borderRadius = '6px';

      if (this.selectedRoom && this.selectedRoom.id === room.id) {
        li.style.border = '1px solid #10b981';
        li.style.background = '#1e293b';
      }

      if (room.players >= room.max) {
        li.style.color = '#ef4444';
      } else {
        li.addEventListener('click', () => {
          this.selectedRoom = room;
          Array.from(this.list.children).forEach((c) => {
            if (c instanceof HTMLElement) {
              c.style.border = 'none';
              c.style.background = 'transparent';
            }
          });
          li.style.border = '1px solid #10b981';
          li.style.background = '#1e293b';
          this.btn.disabled = this.input.value.trim() === '';
        });
      }
      this.list.appendChild(li);
    });

    this.btn.disabled = !this.selectedRoom || this.input.value.trim() === '';
  }
}