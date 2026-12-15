using System.Net;

namespace OsuLocalProfiles.Clients;

/// <summary>One outbound queue for the app. Loopback calls stay local and never wait behind external traffic.</summary>
internal sealed class OutboundRequestHandler(HttpMessageHandler inner, RequestGate gate) : DelegatingHandler(inner)
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var uri = request.RequestUri;
        if (uri is null || uri.IsLoopback || uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase))
            return await base.SendAsync(request, cancellationToken);

        var current = request;
        var redirected = new List<HttpRequestMessage>();
        try
        {
            for (var hop = 0; ; hop++)
            {
                var response = await gate.Run(() => base.SendAsync(current, cancellationToken));
                if ((int)response.StatusCode == 429)
                {
                    var retryAfter = response.Headers.TryGetValues("Retry-After", out var values) ? string.Join(", ", values) : null;
                    gate.PauseFor(RequestGate.RetryAfterMs(retryAfter, Js.Now()));
                }

                if (hop >= 10 || !IsRedirect(response.StatusCode) || response.Headers.Location is not { } location)
                    return response;

                var target = location.IsAbsoluteUri ? location : new Uri(current.RequestUri!, location.OriginalString);
                if (target.Scheme is not ("http" or "https") ||
                    (current.RequestUri?.Scheme == "https" && target.Scheme != "https") || !CanFollow(current, response.StatusCode)) return response;
                var next = Redirect(current, target, response.StatusCode);
                if (next is null) return response;
                response.Dispose();
                redirected.Add(next);
                current = next;
            }
        }
        finally
        {
            foreach (var hop in redirected) hop.Dispose();
        }
    }

    private static bool IsRedirect(HttpStatusCode status) => status is HttpStatusCode.MovedPermanently
        or HttpStatusCode.Redirect or HttpStatusCode.RedirectMethod or HttpStatusCode.TemporaryRedirect or HttpStatusCode.PermanentRedirect;

    private static bool CanFollow(HttpRequestMessage request, HttpStatusCode status) =>
        request.Method == HttpMethod.Get || request.Method == HttpMethod.Head ||
        (status is HttpStatusCode.MovedPermanently or HttpStatusCode.Redirect or HttpStatusCode.RedirectMethod && request.Method == HttpMethod.Post);

    private static HttpRequestMessage? Redirect(HttpRequestMessage source, Uri target, HttpStatusCode status)
    {
        var switchToGet = status is HttpStatusCode.MovedPermanently or HttpStatusCode.Redirect or HttpStatusCode.RedirectMethod;
        var next = new HttpRequestMessage(switchToGet ? HttpMethod.Get : source.Method, target);
        var sameOrigin = source.RequestUri is { } from && from.Scheme == target.Scheme && from.Host == target.Host && from.Port == target.Port;
        foreach (var header in source.Headers)
        {
            if (header.Key.Equals("Host", StringComparison.OrdinalIgnoreCase)) continue;
            if (!sameOrigin && (header.Key.Equals("Authorization", StringComparison.OrdinalIgnoreCase) ||
                header.Key.Equals("Cookie", StringComparison.OrdinalIgnoreCase) ||
                header.Key.Equals("Proxy-Authorization", StringComparison.OrdinalIgnoreCase))) continue;
            next.Headers.TryAddWithoutValidation(header.Key, header.Value);
        }
        return next;
    }

    public static HttpClient CreateClient(TimeSpan? timeout = null) => new(
        new OutboundRequestHandler(new SocketsHttpHandler { AllowAutoRedirect = false, AutomaticDecompression = DecompressionMethods.All }, RequestGate.Shared))
    {
        Timeout = timeout ?? System.Threading.Timeout.InfiniteTimeSpan,
    };
}
