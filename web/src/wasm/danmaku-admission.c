// Compact congested display queues. The caller encodes a room in the low five
// bits and marks personal/paid messages with bit 5. Return a chronological mask.
// Build from this directory using clang --target=wasm32 -Oz -nostdlib -fno-builtin
// -Wl,--no-entry,--export-memory,--strip-all danmaku-admission.c -o danmaku-admission.wasm
typedef unsigned char byte;
enum { MAX_ITEMS = 4096, ROOMS = 32 };
static byte entries[MAX_ITEMS], kept[MAX_ITEMS];

__attribute__((export_name("entries"))) byte *entry_buffer(void) { return entries; }
__attribute__((export_name("kept"))) byte *keep_buffer(void) { return kept; }

__attribute__((export_name("select_recent")))
void select_recent(int n, int capacity) {
    if (n < 0 || n > MAX_ITEMS || capacity < 0) return;
    int counts[ROOMS] = {0}, selected[ROOMS] = {0};
    for (int i = n - 1; i >= 0; --i) {
        kept[i] = 0;
        if (entries[i] & ROOMS) {
            if (capacity > 0) { kept[i] = 1; --capacity; }
        } else {
            ++counts[entries[i] & (ROOMS - 1)];
        }
    }
    // Find the largest uniform quota that fits. Quiet rooms keep all of their
    // arrivals; remaining seats go to the most recent entries of busier rooms.
    int low = 0, high = capacity;
    while (low < high) {
        int mid = (low + high + 1) / 2, used = 0;
        for (int r = 0; r < ROOMS; ++r) used += counts[r] < mid ? counts[r] : mid;
        if (used <= capacity) low = mid;
        else high = mid - 1;
    }
    for (int r = 0; r < ROOMS; ++r) capacity -= counts[r] < low ? counts[r] : low;
    for (int i = n - 1; i >= 0; --i) {
        if (entries[i] & ROOMS) continue;
        int room = entries[i] & (ROOMS - 1);
        if (selected[room] < low) { ++selected[room]; kept[i] = 1; }
        else if (selected[room] == low && capacity > 0) {
            ++selected[room]; --capacity; kept[i] = 1;
        }
    }
}
