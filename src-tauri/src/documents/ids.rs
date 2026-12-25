use std::collections::HashSet;

/// Stable IDs are allocated from unused values, never from an object's position or a saturated maximum.
pub(super) struct NumericIds {
    used: HashSet<u32>,
    next: Option<u32>,
    last: u32,
}

impl NumericIds {
    pub(super) fn new(first: u32, last: u32) -> Self {
        Self {
            used: HashSet::new(),
            next: (first <= last).then_some(first),
            last,
        }
    }

    pub(super) fn reserve(&mut self, id: u32) {
        self.used.insert(id);
    }

    pub(super) fn allocate(&mut self) -> Option<u32> {
        while let Some(id) = self.next {
            self.next = id.checked_add(1).filter(|next| *next <= self.last);
            if self.used.insert(id) {
                return Some(id);
            }
        }
        None
    }
}
