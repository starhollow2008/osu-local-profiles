namespace OsuLocalProfiles.Tests;

/// <summary>Stop on a long job (#56): dotnet/App/Stopper.cs.</summary>
public sealed class StopperTests
{
    [Fact]
    public void Stop_does_nothing_between_jobs()
    {
        var stopper = new Stopper();
        Assert.False(stopper.Running);
        Assert.False(stopper.Stop());

        var token = stopper.Begin();
        stopper.End();
        Assert.False(stopper.Stop());
        Assert.False(token.IsCancellationRequested);
    }

    [Fact]
    public void Jobs_queued_together_are_stopped_together()
    {
        var stopper = new Stopper();
        var first = stopper.Begin();
        var second = stopper.Begin();
        Assert.True(stopper.Running);

        Assert.True(stopper.Stop());
        Assert.True(first.IsCancellationRequested);
        Assert.True(second.IsCancellationRequested);
        Assert.False(stopper.Running);
    }

    [Fact]
    public void A_job_started_after_a_stop_is_not_stopped_by_it()
    {
        var stopper = new Stopper();
        var stopped = stopper.Begin();
        stopper.Stop();

        // Started while the stopped one is still finishing its last play.
        var next = stopper.Begin();
        Assert.False(next.IsCancellationRequested);
        Assert.True(stopper.Running);
        stopper.End();
        stopper.End();

        var after = stopper.Begin();
        Assert.False(after.IsCancellationRequested);
        Assert.True(stopped.IsCancellationRequested);
    }
}
