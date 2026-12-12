using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web;
using System.Web.Script.Serialization;

internal static class PollServer
{
    private static readonly object Gate = new object();
    private static readonly string HostKey = Guid.NewGuid().ToString("N");
    private static readonly string RoomKey = Guid.NewGuid().ToString("N").Substring(0, 10);
    private static readonly Dictionary<string, DateTime> Guests = new Dictionary<string, DateTime>();
    private static readonly Dictionary<string, Poll> Polls = new Dictionary<string, Poll>();
    private static readonly Regex IdFormat = new Regex(@"^[a-zA-Z0-9_-]{1,48}$");
    private static readonly string Folder = AppDomain.CurrentDomain.BaseDirectory;
    private static Poll active;
    private static long revision;
    private static int port;

    private sealed class Poll
    {
        public string Id, Title, Context, Prompt;
        public string[] Choices;
        public bool Open;
        public int? Correct;
        public readonly Dictionary<string, int> Votes = new Dictionary<string, int>();
    }

    private sealed class Update
    {
        public long Revision { get; set; }
        public string Id { get; set; }
        public string Title { get; set; }
        public string Context { get; set; }
        public string Prompt { get; set; }
        public string[] Choices { get; set; }
        public bool Open { get; set; }
        public int? Correct { get; set; }
    }

    private sealed class Vote
    {
        public string Id { get; set; }
        public string Client { get; set; }
        public int Choice { get; set; }
    }

    private static int Main(string[] args)
    {
        var listener = new TcpListener(IPAddress.Any, 8787);
        try { listener.Start(128); }
        catch (SocketException ex)
        {
            if (ex.SocketErrorCode != SocketError.AddressAlreadyInUse) throw;
            listener = new TcpListener(IPAddress.Any, 0);
            listener.Start(128);
        }
        port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var hostUrl = "http://127.0.0.1:" + port + "/host?key=" + HostKey;
        Console.WriteLine("Live Polling is running. Keep this window open.");
        Console.WriteLine("Presenter: " + hostUrl);
        Console.WriteLine("Close this window to end the session.");
        if (!args.Contains("--no-browser"))
        {
            try { Process.Start(new ProcessStartInfo(hostUrl) { UseShellExecute = true }); }
            catch (System.ComponentModel.Win32Exception) { Console.WriteLine("Open the presenter link above in your browser."); }
        }
        while (true)
        {
            var connection = listener.AcceptTcpClient();
            ThreadPool.QueueUserWorkItem(_ => Serve(connection));
        }
    }

    private static void Serve(TcpClient client)
    {
        using (client)
        {
            client.ReceiveTimeout = 5000;
            client.SendTimeout = 5000;
            var stream = client.GetStream();
            try { Route(stream, IPAddress.IsLoopback(((IPEndPoint)client.Client.RemoteEndPoint).Address)); }
            catch (ArgumentException) { TryError(stream, 400, "Invalid request."); }
            catch (InvalidOperationException) { TryError(stream, 400, "Invalid request."); }
            catch (IOException) { }
            catch (SocketException) { }
        }
    }

    private static void TryError(Stream stream, int code, string message)
    {
        try { Reply(stream, code, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes(message)); }
        catch (IOException) { }
        catch (SocketException) { }
    }

    private static void Route(Stream stream, bool local)
    {
        string request = ReadLine(stream, 4096);
        if (request == null) return;
        string[] parts = request.Split(' ');
        if (parts.Length != 3 || !parts[1].StartsWith("/") || parts[1].StartsWith("//"))
        { TryError(stream, 400, "Invalid request."); return; }
        Uri url;
        if (!Uri.TryCreate("http://localhost" + parts[1], UriKind.Absolute, out url) || url.Host != "localhost")
        { TryError(stream, 400, "Invalid request."); return; }
        var query = HttpUtility.ParseQueryString(url.Query);
        string path = url.AbsolutePath;
        string method = parts[0];
        int length = 0, total = 0;
        for (string header = ReadLine(stream, 8192); !String.IsNullOrEmpty(header); header = ReadLine(stream, 8192))
        {
            total += header.Length;
            if (total > 16000) throw new ArgumentException();
            if (header.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase) &&
                (!int.TryParse(header.Substring(15).Trim(), out length) || length < 0 || length > 8192))
                throw new ArgumentException();
        }
        bool host = local && query["key"] == HostKey;
        bool room = query["room"] == RoomKey;
        if (method == "GET" && path == "/host" && host) { FileReply(stream, "index.html", "text/html"); return; }
        if (method == "GET" && path == "/qr.js" && local) { FileReply(stream, "qr.js", "text/javascript"); return; }
        if (method == "GET" && path == "/join/" + RoomKey) { FileReply(stream, "audience.html", "text/html"); return; }
        if (method == "GET" && path == "/api/host" && host)
        {
            lock (Gate)
            {
                var poll = active;
                var counts = poll == null ? new int[0] : Enumerable.Range(0, poll.Choices.Length)
                    .Select(i => poll.Votes.Values.Count(value => value == i)).ToArray();
                JsonReply(stream, new { urls = JoinUrls(), joined = Guests.Values.Count(t => DateTime.UtcNow - t < TimeSpan.FromSeconds(45)),
                    id = poll == null ? null : poll.Id, open = poll == null ? (bool?)null : poll.Open, counts });
            }
            return;
        }
        if (method == "POST" && path == "/api/host" && host)
        {
            var update = ReadJson<Update>(stream, length);
            if (update == null || update.Revision < 1) throw new ArgumentException();
            lock (Gate)
            {
                if (update.Revision > revision)
                {
                    if (update.Id == null) active = null;
                    else
                    {
                        if (!IdFormat.IsMatch(update.Id) || update.Choices == null ||
                            update.Choices.Length < 2 || update.Choices.Length > 6 ||
                            update.Choices.Any(x => String.IsNullOrWhiteSpace(x) || x.Length > 240) ||
                            String.IsNullOrWhiteSpace(update.Prompt) || update.Prompt.Length > 300 ||
                            update.Title == null || update.Title.Length > 180 ||
                            update.Context == null || update.Context.Length > 500 ||
                            (update.Correct.HasValue && (update.Correct < 0 || update.Correct >= update.Choices.Length)))
                            throw new ArgumentException();
                        Poll poll;
                        if (!Polls.TryGetValue(update.Id, out poll) || !poll.Choices.SequenceEqual(update.Choices))
                        {
                            if (Polls.Count >= 100 && !Polls.ContainsKey(update.Id)) throw new ArgumentException();
                            poll = new Poll { Id = update.Id, Choices = update.Choices };
                            Polls[update.Id] = poll;
                        }
                        poll.Title = update.Title;
                        poll.Context = update.Context;
                        poll.Prompt = update.Prompt;
                        poll.Open = update.Open;
                        poll.Correct = update.Open ? null : update.Correct;
                        active = poll;
                    }
                    revision = update.Revision;
                }
                JsonReply(stream, new { ok = true });
            }
            return;
        }
        if (method == "GET" && path == "/api/state" && room)
        {
            var person = query["client"];
            if (!ValidGuest(person)) throw new ArgumentException();
            lock (Gate)
            {
                var poll = active;
                int vote;
                MarkPresent(person);
                JsonReply(stream, new {
                    poll = poll == null ? null : new { id = poll.Id, title = poll.Title, context = poll.Context, prompt = poll.Prompt,
                        choices = poll.Choices, open = poll.Open, correct = poll.Correct,
                        vote = poll.Votes.TryGetValue(person, out vote) ? (int?)vote : null }
                });
            }
            return;
        }
        if (method == "POST" && path == "/api/vote" && room)
        {
            var vote = ReadJson<Vote>(stream, length);
            if (vote == null || !ValidGuest(vote.Client)) throw new ArgumentException();
            lock (Gate)
            {
                if (active == null || !active.Open || active.Id != vote.Id)
                { TryError(stream, 409, "Voting has closed."); return; }
                if (vote.Choice < 0 || vote.Choice >= active.Choices.Length) throw new ArgumentException();
                if (!active.Votes.ContainsKey(vote.Client) && active.Votes.Count >= 500)
                { TryError(stream, 409, "The poll is full."); return; }
                MarkPresent(vote.Client);
                active.Votes[vote.Client] = vote.Choice;
                JsonReply(stream, new { ok = true });
            }
            return;
        }
        TryError(stream, 404, "This session link is unavailable.");
    }

    private static string[] JoinUrls()
    {
        var addresses = NetworkInterface.GetAllNetworkInterfaces()
            .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback)
            .OrderByDescending(n => n.NetworkInterfaceType == NetworkInterfaceType.Wireless80211)
            .ThenByDescending(n => n.GetIPProperties().GatewayAddresses.Count > 0)
            .SelectMany(n => n.GetIPProperties().UnicastAddresses)
            .Select(a => a.Address)
            .Where(a => a.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(a))
            .Select(a => a.ToString()).Distinct().ToList();
        if (addresses.Count == 0) addresses.Add("127.0.0.1");
        return addresses.Select(a => "http://" + a + ":" + port + "/join/" + RoomKey).ToArray();
    }

    private static bool ValidGuest(string value)
    {
        return value != null && value.Length >= 16 && IdFormat.IsMatch(value);
    }

    private static void MarkPresent(string person)
    {
        if (Guests.Count >= 750)
            foreach (string id in Guests.Where(p => DateTime.UtcNow - p.Value > TimeSpan.FromMinutes(2)).Select(p => p.Key).ToArray())
                Guests.Remove(id);
        if (Guests.Count < 750 || Guests.ContainsKey(person)) Guests[person] = DateTime.UtcNow;
    }

    private static string ReadLine(Stream stream, int max)
    {
        var buffer = new List<byte>();
        while (buffer.Count <= max)
        {
            int next = stream.ReadByte();
            if (next == -1) return null;
            if (next == 10) return Encoding.ASCII.GetString(buffer.ToArray()).TrimEnd('\r');
            buffer.Add((byte)next);
        }
        throw new ArgumentException();
    }

    private static T ReadJson<T>(Stream stream, int length)
    {
        var body = new byte[length];
        for (int offset = 0; offset < length;)
        {
            int count = stream.Read(body, offset, length - offset);
            if (count == 0) throw new ArgumentException();
            offset += count;
        }
        return new JavaScriptSerializer().Deserialize<T>(Encoding.UTF8.GetString(body));
    }

    private static void FileReply(Stream stream, string filename, string type)
    {
        string path = Path.Combine(Folder, filename);
        if (!File.Exists(path)) { TryError(stream, 404, "A session file is missing."); return; }
        Reply(stream, 200, type + "; charset=utf-8", File.ReadAllBytes(path));
    }

    private static void JsonReply(Stream stream, object value)
    {
        Reply(stream, 200, "application/json; charset=utf-8", Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(value)));
    }

    private static void Reply(Stream stream, int status, string type, byte[] body)
    {
        string reason = status == 200 ? "OK" : status == 404 ? "Not Found" : status == 409 ? "Conflict" : "Bad Request";
        byte[] head = Encoding.ASCII.GetBytes("HTTP/1.1 " + status + " " + reason + "\r\nContent-Type: " + type +
            "\r\nContent-Length: " + body.Length + "\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n\r\n");
        stream.Write(head, 0, head.Length);
        stream.Write(body, 0, body.Length);
    }
}
