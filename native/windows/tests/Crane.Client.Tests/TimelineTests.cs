using Crane.Client;
using Crane.Client.Timeline;
using Xunit;

public class TimelineTests
{
    private static SessionEvent E(string json) => SessionEvent.ParseJson(json)!;

    [Fact]
    public void StreamingRowStaysLastAndIsReplacedByAssistant()
    {
        var t = new TimelineModel();
        t.Apply(E("{\"id\":1,\"type\":\"session_start\",\"turn\":0}"));
        t.Apply(E("{\"id\":2,\"type\":\"user\",\"text\":\"你好\",\"turn\":1}"));
        t.Apply(E("{\"type\":\"delta\",\"text\":\"第一\"}"));
        var c = t.Apply(E("{\"type\":\"delta\",\"text\":\"段\"}"));
        Assert.False(c.Structural); // 流式只改最后一项
        Assert.Equal("live", t.Items[^1].Id);
        Assert.Equal("第一段", t.Items[^1].Text);
        t.Apply(E("{\"id\":3,\"type\":\"tool_call\",\"call\":{\"id\":\"c1\",\"name\":\"bash\",\"args\":{\"command\":\"ls\"}},\"turn\":1}"));
        Assert.Equal("live", t.Items[^1].Id); // 工具行插在流式项前面
        Assert.Equal("ls", t.Items[^2].Meta);
        t.Apply(E("{\"id\":4,\"type\":\"assistant\",\"text\":\"第一段。\",\"model\":\"m\",\"turn\":1}"));
        Assert.Equal("e4", t.Items[^1].Id);
        Assert.Equal("m", t.Items[^1].Meta);
        t.Apply(E("{\"id\":5,\"type\":\"tool_result\",\"callId\":\"c1\",\"name\":\"bash\",\"output\":\"a\",\"ok\":true,\"turn\":1}"));
        Assert.True(t.Items.Single(i => i.Id == "tc1").Ok);
        t.Apply(E("{\"id\":6,\"type\":\"done\",\"status\":\"cancelled\",\"text\":\"\",\"turn\":1}"));
        Assert.False(t.Running);
        Assert.Equal("已停止", t.Items[^1].Text);
    }

    [Fact]
    public void ReplayedEventsAreIgnoredAndUnknownTypesDoNotCrash()
    {
        var t = new TimelineModel();
        t.Apply(E("{\"id\":2,\"type\":\"user\",\"text\":\"a\"}"));
        t.Apply(E("{\"id\":2,\"type\":\"user\",\"text\":\"a\"}"));
        t.Apply(E("{\"id\":3,\"type\":\"some_future_type\",\"x\":1}"));
        Assert.Single(t.Items);
        Assert.Equal(3, t.LastEventId);
    }

    [Fact]
    public void ApprovalDecisionUpdatesItsRow()
    {
        var t = new TimelineModel();
        t.Apply(E("{\"id\":1,\"type\":\"approval\",\"requestId\":\"r\",\"call\":{\"id\":\"c\",\"name\":\"write\",\"args\":{}},\"reason\":\"写文件\"}"));
        var c = t.Apply(E("{\"id\":2,\"type\":\"approval_decision\",\"requestId\":\"r\",\"allow\":true}"));
        Assert.Equal("已允许：write", t.Items[0].Text);
        Assert.Contains(t.Items[0], c.Updated);
    }

    [Fact]
    public void TurnEndingWithoutAssistantKeepsStreamedText()
    {
        var t = new TimelineModel();
        t.Apply(E("{\"id\":1,\"type\":\"user\",\"text\":\"a\"}"));
        t.Apply(E("{\"type\":\"delta\",\"text\":\"半截\"}"));
        t.Apply(E("{\"id\":2,\"type\":\"done\",\"status\":\"interrupted\"}"));
        Assert.Equal("半截", t.Items[1].Text);
        Assert.False(t.Items[1].IsStreaming);
        Assert.NotEqual("live", t.Items[1].Id);
    }

    [Fact]
    public void TwelveThousandFiveHundredEventsAreFast()
    {
        var events = new List<SessionEvent>();
        long id = 0;
        for (var turn = 1; events.Count < 12500; turn++)
        {
            events.Add(new SessionEvent { Id = ++id, Type = "user", Text = $"第 {turn} 轮" });
            events.Add(new SessionEvent { Id = ++id, Type = "assistant", Text = "看一下", ToolCalls = [new ToolCallInfo($"c{turn}", "bash", "rg")] });
            events.Add(new SessionEvent { Id = ++id, Type = "tool_result", CallId = $"c{turn}", Name = "bash", Output = "ok", Ok = true });
            events.Add(new SessionEvent { Id = ++id, Type = "assistant", Text = "## 小结\n\n段落一。\n\n```ts\nconst a = 1;\n```\n\n- 列表" });
            events.Add(new SessionEvent { Id = ++id, Type = "done", Status = "done" });
        }
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var t = new TimelineModel();
        t.Apply(events);
        var rows = new RowIndex();
        rows.Rebuild(t.Items);
        sw.Stop();
        Assert.Equal(10000, t.Count);
        Assert.Equal(2500 * (1 + 1 + 1 + 4), rows.Count);
        Assert.True(sw.ElapsedMilliseconds < 2000, $"{sw.ElapsedMilliseconds} ms");
    }
}

public class TimelineSyncTests
{
    private static EventPage Page(long from, int n, bool more, string epoch = "e1") =>
        new(Enumerable.Range(1, n).Select(i => new SessionEvent { Id = from + i, Type = "user", Text = "x" }).ToList(), false, epoch, more);

    [Fact]
    public async Task PagesUntilDoneAndCarriesEpoch()
    {
        var paths = new List<string>();
        var pages = new Queue<EventPage>([Page(0, 200, true), Page(200, 50, false)]);
        var got = 0;
        var (cursor, _) = await TimelineSync.RunAsync("/api/roles/r/sessions/s", default, (p, _) => { paths.Add(p); return Task.FromResult(pages.Dequeue()); }, (ev, _, _) => got += ev.Count, CancellationToken.None);
        Assert.Equal(250, got);
        Assert.Equal(new SessionCursor(250, "e1"), cursor);
        Assert.Equal("/api/roles/r/sessions/s/events?stream=0&since=0&limit=200", paths[0]);
        Assert.Equal("/api/roles/r/sessions/s/events?stream=0&since=200&limit=200&epoch=e1", paths[1]);
    }

    [Fact]
    public async Task CursorResetRestartsFromZeroOnceAndReplaces()
    {
        var calls = 0;
        var replaced = new List<bool>();
        await TimelineSync.RunAsync("/s", new SessionCursor(500, "old"), (p, _) =>
        {
            calls++;
            if (calls == 1) throw new CoreApiException(409, "cursor_reset", "cursor_reset", null);
            Assert.Contains("since=0", p);
            return Task.FromResult(Page(0, 3, false, "new"));
        }, (_, _, replace) => replaced.Add(replace), CancellationToken.None);
        Assert.Equal([true], replaced);
    }

    [Fact]
    public void RejectsPagesThatGoBackwards()
    {
        Assert.Throws<TimelineSyncException>(() => TimelineSync.Validate(Page(0, 3, false), new SessionCursor(5, null)));
        Assert.Throws<TimelineSyncException>(() => TimelineSync.Validate(new EventPage([], false, "e", true), new SessionCursor(5, "e")));
        Assert.Throws<TimelineSyncException>(() => TimelineSync.Validate(Page(5, 1, false, "other"), new SessionCursor(5, "e")));
    }
}

public class MarkdownTests
{
    [Fact]
    public void SplitsBlocks()
    {
        var b = Markdown.Split("## 标题\n\n第一段\n续行\n\n- 一\n- 二\n1. 三\n\n```ts\nconst a = 1;\n```\n> 引用");
        Assert.Equal([BlockKind.Heading, BlockKind.Paragraph, BlockKind.ListItem, BlockKind.ListItem, BlockKind.ListItem, BlockKind.Code, BlockKind.Quote], b.Select(x => x.Kind));
        Assert.Equal("第一段\n续行", b[1].Text);
        Assert.Equal("ts", b[5].Extra);
        Assert.Equal("const a = 1;", b[5].Text);
        Assert.Equal(2, b[0].Level);
    }

    [Fact]
    public void UnclosedFenceDuringStreamingIsStillACodeBlock()
    {
        var b = Markdown.Split("说明\n\n```py\nprint(1)");
        Assert.Equal(BlockKind.Code, b[^1].Kind);
        Assert.Equal("print(1)", b[^1].Text);
    }

    [Fact]
    public void LongParagraphsAndCodeAreChunked()
    {
        var para = string.Concat(Enumerable.Repeat("这是一个句子。", 1000)); // 7000 字
        var chunks = Markdown.ChunkParagraph(para).ToList();
        Assert.True(chunks.Count >= 6);
        Assert.All(chunks, c => Assert.True(c.Length <= Markdown.MaxParagraph));
        Assert.Equal(para, string.Concat(chunks));
        var code = "```\n" + string.Join("\n", Enumerable.Range(0, 150).Select(i => $"line{i}")) + "\n```";
        Assert.Equal(3, Markdown.Split(code).Count);
    }

    [Fact]
    public void InlineBoldAndCode()
    {
        var s = Markdown.Inline("用 **粗体** 和 `code` 以及 * 星号");
        Assert.Contains(s, x => x.Bold && x.Text == "粗体");
        Assert.Contains(s, x => x.Code && x.Text == "code");
        Assert.Equal("用 粗体 和 code 以及 * 星号", string.Concat(s.Select(x => x.Text)));
    }

    [Fact]
    public void StreamingOnlyChangesTailBlocks()
    {
        var item = new TimelineItem { Id = "live", Kind = ItemKind.Assistant, Text = "段一。\n\n段二", IsStreaming = true };
        var rows = new RowIndex();
        rows.Rebuild([new TimelineItem { Id = "e1", Kind = ItemKind.User, Text = "问" }, item]);
        Assert.Equal(3, rows.Count);
        var firstKey = rows.KeyOf(1);
        item.Text += "继续\n\n段三";
        item.Version++;
        Assert.True(rows.UpdateTail(1));
        Assert.Equal(4, rows.Count);
        Assert.Equal(firstKey, rows.KeyOf(1));
        Assert.Equal("段二继续", rows.Row(2).Block.Text);
        Assert.Equal(3, rows.IndexOfKey("live#3"));
        Assert.Equal(3, rows.IndexOfKey("live#9")); // 行数变少时落到最后一行
        Assert.Equal(-1, rows.IndexOfKey("gone#0"));
    }
}

public class AnchorLayoutTests
{
    private static Func<int, double> Heights(double[] h) => i => h[i];

    [Fact]
    public void PinnedShowsTheEndAndShortContentTopAligns()
    {
        var h = Enumerable.Repeat(100.0, 50).ToArray();
        var l = new AnchorLayout();
        var placed = l.Arrange(50, 450, 0, Heights(h));
        Assert.Equal(49, placed[^1].Index);
        Assert.Equal(350, placed[^1].Top);
        Assert.Equal(45, l.Anchor);
        Assert.Equal(50, l.Offset);

        var shortList = new AnchorLayout().Arrange(2, 450, 0, Heights(h));
        Assert.Equal(0, shortList[0].Top);
    }

    [Fact]
    public void GrowthBelowTheAnchorNeverMovesWhatIsBeingRead()
    {
        var h = Enumerable.Repeat(100.0, 50).ToArray();
        var l = new AnchorLayout();
        l.Arrange(50, 450, 0, Heights(h));
        l.ScrollBy(-1000, 50, Heights(h));
        var before = l.Arrange(50, 450, 200, Heights(h)).Single(p => p.Index == 37);
        h[49] = 5000;           // 最后一行（流式）一直变高
        h[45] = 300;            // 视口下面的工具结果到了
        var after = l.Arrange(50, 450, 200, Heights(h)).Single(p => p.Index == 37);
        Assert.Equal(before.Top, after.Top);
        h[10] = 900;            // 视口上面的行高度变了
        Assert.Equal(before.Top, l.Arrange(50, 450, 200, Heights(h)).Single(p => p.Index == 37).Top);
        Assert.False(l.Pinned);
    }

    [Fact]
    public void PinnedFollowsStreamingGrowth()
    {
        var h = Enumerable.Repeat(100.0, 10).ToArray();
        var l = new AnchorLayout();
        l.Arrange(10, 450, 0, Heights(h));
        h[9] = 600;
        var placed = l.Arrange(10, 450, 0, Heights(h));
        Assert.Equal(450, placed[^1].Top + placed[^1].Height);
        Assert.True(l.Pinned);
    }

    [Fact]
    public void ScrollingPastTheEndPinsAndPastTheTopClamps()
    {
        var h = Enumerable.Range(0, 100).Select(i => 40.0 + i % 7 * 13).ToArray();
        var l = new AnchorLayout();
        l.Arrange(100, 500, 0, Heights(h));
        l.ScrollBy(-100000, 100, Heights(h));
        var top = l.Arrange(100, 500, 0, Heights(h));
        Assert.Equal(0, top[0].Index);
        Assert.Equal(0, top[0].Top);
        l.ScrollBy(100000, 100, Heights(h));
        var end = l.Arrange(100, 500, 0, Heights(h));
        Assert.True(l.Pinned);
        Assert.Equal(500, end[^1].Top + end[^1].Height, 3);
    }

    [Fact]
    public void ScrollUpThenDownReturnsToTheSameSpot()
    {
        var h = Enumerable.Range(0, 400).Select(i => 30.0 + (i * 37 % 11) * 20).ToArray();
        var l = new AnchorLayout();
        l.Arrange(400, 800, 0, Heights(h));
        l.ScrollBy(-300, 400, Heights(h));
        var a = (l.Anchor, l.Offset);
        for (var i = 0; i < 80; i++) { l.ScrollBy(-350, 400, Heights(h)); l.Arrange(400, 800, 400, Heights(h)); }
        for (var i = 0; i < 80; i++) { l.ScrollBy(350, 400, Heights(h)); l.Arrange(400, 800, 400, Heights(h)); }
        Assert.Equal(a.Anchor, l.Anchor);
        Assert.Equal(a.Offset, l.Offset, 6);
    }

    [Fact]
    public void JumpToStartAndEstimates()
    {
        var h = Enumerable.Repeat(50.0, 1000).ToArray();
        var l = new AnchorLayout();
        l.JumpToStart();
        Assert.Equal(0, l.Arrange(1000, 500, 0, Heights(h))[0].Index);
        var (pos, total) = AnchorLayout.Estimate(10, 20, 1000, Heights(h));
        Assert.Equal(520, pos);
        Assert.Equal(50000, total);
        Assert.Equal((10, 20.0), AnchorLayout.Locate(520, 1000, Heights(h)));
    }
}
