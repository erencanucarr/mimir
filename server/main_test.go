package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestNormalizeURL(t *testing.T) {
	cases := map[string]string{
		"https://shop.example/item-p-1?utm_source=x&boutiqueId=5&merchantId=7": "https://shop.example/item-p-1",
		"https://www.youtube.com/watch?v=abc&fbclid=zz":                        "https://www.youtube.com/watch?v=abc",
		"https://example.com/search?q=a+b&gclid=1&page=2":                      "https://example.com/search?q=a+b&page=2",
		"https://example.com/?":                                                "https://example.com/",
		"https://example.com/docs#install":                                     "https://example.com/docs#install",
		"chrome://settings":                                                    "",
		"file:///etc/passwd":                                                   "",
	}
	for in, want := range cases {
		if got := normalizeURL(in); got != want {
			t.Errorf("normalizeURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func newStore(t *testing.T) *Store {
	t.Helper()
	s, err := open(t.TempDir(), 3, 5, 1000, nil)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestVisitsMergePerPage(t *testing.T) {
	s := newStore(t)
	x := "https://shop.example/phone-x-p-1"
	y := "https://shop.example/phone-y-p-2"
	s.addVisit(x+"?utm_source=ad", "Phone X", 1000, "laptop")
	s.addVisit(x, "Phone X", 2000, "laptop")
	s.addVisit(y, "Phone Y", 3000, "laptop")
	s.addVisit(x, "Phone X", 4000, "desktop")

	if len(s.data.Pages) != 2 {
		t.Fatalf("got %d pages, want 2", len(s.data.Pages))
	}
	p := s.index[x]
	if p.Count != 3 || p.Devices["laptop"].Count != 2 || p.Devices["desktop"].Count != 1 || p.Last != 4000 {
		t.Fatalf("page x = %+v", p)
	}
	if s.index[y].Count != 1 {
		t.Fatalf("page y count = %d, want 1", s.index[y].Count)
	}
	if s.visits() != 4 {
		t.Fatalf("visits = %d, want 4", s.visits())
	}
}

func TestResentVisitsAreIgnored(t *testing.T) {
	s := newStore(t)
	u := "https://example.com/a"
	if !s.addVisit(u, "A", 1000, "laptop") || !s.addVisit(u, "A", 2000, "laptop") {
		t.Fatal("new visits were not added")
	}
	if s.addVisit(u, "A", 1000, "laptop") || s.addVisit(u, "A", 2000, "laptop") {
		t.Fatal("a resent visit was counted again")
	}
	if !s.addVisit(u, "A", 1500, "desktop") {
		t.Fatal("another device's visit was ignored")
	}
	if c := s.index[u].Count; c != 3 {
		t.Fatalf("count = %d, want 3", c)
	}
}

func TestRecentAndLimit(t *testing.T) {
	s := newStore(t)
	s.maxHist = 2
	for i := 1; i <= recentHits+5; i++ {
		s.addVisit("https://example.com/a", "A", float64(i), "laptop")
	}
	if n := len(s.index["https://example.com/a"].Recent); n != recentHits {
		t.Fatalf("recent = %d, want %d", n, recentHits)
	}
	s.addVisit("https://example.com/b", "B", 100, "laptop")
	s.addVisit("https://example.com/c", "C", 200, "laptop")
	s.trim()
	if len(s.data.Pages) != 2 || s.index["https://example.com/a"] != nil {
		t.Fatalf("the least recently visited page was not dropped: %d pages", len(s.data.Pages))
	}
}

func TestOldFormatIsConverted(t *testing.T) {
	dir := t.TempDir()
	old := map[string]any{
		"bookmarks": map[string]any{"rev": 0},
		"history": []Visit{
			{Seq: 1, URL: "https://example.com/a?utm_medium=mail", Title: "A", Time: 1000, Device: "laptop"},
			{Seq: 2, URL: "https://example.com/a", Title: "A", Time: 2000, Device: "laptop"},
			{Seq: 3, URL: "https://example.com/b", Title: "B", Time: 3000, Device: "desktop"},
		},
		"seq": 3,
	}
	b, _ := json.Marshal(old)
	if err := os.WriteFile(filepath.Join(dir, "data.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := open(dir, 3, 5, 1000, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.data.Pages) != 2 || s.visits() != 3 || s.data.History != nil {
		t.Fatalf("pages = %d, visits = %d, old history left = %d", len(s.data.Pages), s.visits(), len(s.data.History))
	}
	if _, err := os.Stat(filepath.Join(dir, "data-before-pages.json")); err != nil {
		t.Fatal("the old file was not kept:", err)
	}
	// A second start reads the new format and changes nothing.
	s2, err := open(dir, 3, 5, 1000, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(s2.data.Pages) != 2 || s2.visits() != 3 {
		t.Fatalf("after reopening: pages = %d, visits = %d", len(s2.data.Pages), s2.visits())
	}
}
